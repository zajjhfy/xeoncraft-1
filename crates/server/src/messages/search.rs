use super::{MessageError, MessageRow, SELECT_MESSAGES};
use crate::auth;
use futures_util::TryStreamExt;
use protocol::messages::{
    DEFAULT_SEARCH_LIMIT, MAX_SEARCH_FILTERS, MAX_SEARCH_LIMIT, MAX_SEARCH_OFFSET,
    MAX_SEARCH_QUERY_BYTES, Message, MessageSearchPage, MessageSearchQuery, MessageSearchSort,
};
use sqlx::{QueryBuilder, Sqlite, SqliteConnection, SqlitePool};
use std::{
    cmp::Reverse,
    collections::{BTreeSet, BinaryHeap, HashMap},
};
use uuid::Uuid;

struct Search {
    fts: String,
    short_terms: Vec<String>,
    channels: Vec<String>,
    authors: Vec<String>,
    sort: MessageSearchSort,
    limit: u16,
    offset: u32,
}

fn filter_ids(value: Option<&str>) -> Result<Vec<String>, MessageError> {
    let mut ids = BTreeSet::new();
    for id in value
        .filter(|value| !value.is_empty())
        .into_iter()
        .flat_map(|value| value.split(','))
    {
        ids.insert(Uuid::parse_str(id).map_err(|_| MessageError::InvalidRequest)?);
        if ids.len() > MAX_SEARCH_FILTERS {
            return Err(MessageError::InvalidRequest);
        }
    }
    Ok(ids.into_iter().map(|id| id.to_string()).collect())
}

impl Search {
    fn parse(query: MessageSearchQuery) -> Result<Self, MessageError> {
        let text = query.q.as_deref().unwrap_or_default();
        let limit = query.limit.unwrap_or(DEFAULT_SEARCH_LIMIT);
        let offset = query.offset.unwrap_or_default();
        let sort = query.sort.unwrap_or_default();
        if text.len() > MAX_SEARCH_QUERY_BYTES
            || text.contains('\0')
            || !(1..=MAX_SEARCH_LIMIT).contains(&limit)
            || offset > MAX_SEARCH_OFFSET
        {
            return Err(MessageError::InvalidRequest);
        }
        let channels = filter_ids(query.channel_ids.as_deref())?;
        let authors = filter_ids(query.author_ids.as_deref())?;
        if text.trim().is_empty()
            && (sort == MessageSearchSort::Relevant || (channels.is_empty() && authors.is_empty()))
        {
            return Err(MessageError::InvalidRequest);
        }

        let mut fts_terms = Vec::new();
        let mut short_terms = Vec::new();
        for term in text.split_whitespace() {
            if term.chars().count() < 3 {
                short_terms.push(term.to_lowercase());
            } else if term.to_lowercase() == "крафт" {
                fts_terms.push("(\"крафт\" OR \"craft\")".into());
            } else {
                fts_terms.push(format!("\"{}\"", term.replace('"', "\"\"")));
            }
        }
        Ok(Self {
            fts: fts_terms.join(" AND "),
            short_terms,
            channels,
            authors,
            sort,
            limit,
            offset,
        })
    }

    fn candidates(&self, select: &'static str) -> QueryBuilder<'_, Sqlite> {
        let mut query = QueryBuilder::new(select);
        query.push(" FROM messages m");
        if !self.fts.is_empty() {
            query.push(" JOIN messages_fts ON messages_fts.rowid = m.rowid");
        }
        query.push(" WHERE m.is_pin_notice = 0");
        if !self.fts.is_empty() {
            query.push(" AND messages_fts MATCH ").push_bind(&self.fts);
        }
        if !self.channels.is_empty() {
            query.push(" AND m.channel_id IN ");
            bind_list(&mut query, &self.channels);
        }
        if !self.authors.is_empty() {
            query.push(" AND m.author_id IN ");
            bind_list(&mut query, &self.authors);
        }
        query
    }

    fn order(&self, query: &mut QueryBuilder<'_, Sqlite>) {
        query.push(" ORDER BY ");
        if self.sort == MessageSearchSort::Relevant && !self.fts.is_empty() {
            query.push("bm25(messages_fts), ");
        }
        query.push(if self.sort == MessageSearchSort::Oldest {
            "m.created_at ASC, m.seq ASC, m.id ASC"
        } else {
            "m.created_at DESC, m.seq DESC, m.id DESC"
        });
    }

    async fn matched_ids(
        &self,
        connection: &mut SqliteConnection,
    ) -> Result<(u32, Vec<String>), MessageError> {
        if self.short_terms.is_empty() {
            let count: u32 = self
                .candidates("SELECT COUNT(*)")
                .build_query_scalar()
                .fetch_one(&mut *connection)
                .await?;
            let mut query = self.candidates("SELECT m.id");
            self.order(&mut query);
            query
                .push(" LIMIT ")
                .push_bind(self.limit)
                .push(" OFFSET ")
                .push_bind(self.offset);
            let ids = query.build_query_scalar().fetch_all(connection).await?;
            return Ok((count, ids));
        }

        // Trigram MATCH narrows mixed queries. Stream the remaining bodies to get an exact
        // count without materializing the full result set or hydrating messages outside the page.
        let mut query = self.candidates("SELECT m.id, m.body");
        self.order(&mut query);
        let mut rows = query.build_query_as::<(String, String)>().fetch(connection);
        let mut count = 0u32;
        let mut ids = Vec::new();
        let short_relevance = self.sort == MessageSearchSort::Relevant && self.fts.is_empty();
        let window_end = self.offset as usize + usize::from(self.limit);
        let mut ranked = BinaryHeap::new();
        while let Some((id, body)) = rows.try_next().await? {
            let body = body.to_lowercase();
            if self.short_terms.iter().all(|term| body.contains(term)) {
                if short_relevance {
                    let score: usize = self
                        .short_terms
                        .iter()
                        .map(|term| body.matches(term).count())
                        .sum();
                    // Lower scores and older matches fall out of the requested window first.
                    ranked.push((Reverse(score), count, id));
                    if ranked.len() > window_end {
                        ranked.pop();
                    }
                } else if count >= self.offset && ids.len() < usize::from(self.limit) {
                    ids.push(id);
                }
                count = count
                    .checked_add(1)
                    .ok_or_else(|| anyhow::anyhow!("too many search results"))?;
            }
        }
        if short_relevance {
            ids = ranked
                .into_sorted_vec()
                .into_iter()
                .skip(self.offset as usize)
                .map(|(_, _, id)| id)
                .collect();
        }
        Ok((count, ids))
    }
}

fn bind_list<'a>(query: &mut QueryBuilder<'a, Sqlite>, ids: &'a [String]) {
    query.push("(");
    let mut values = query.separated(", ");
    for id in ids {
        values.push_bind(id);
    }
    values.push_unseparated(")");
}

async fn hydrate(
    connection: &mut SqliteConnection,
    ids: Vec<String>,
) -> Result<Vec<Message>, MessageError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut query = QueryBuilder::<Sqlite>::new(SELECT_MESSAGES);
    query.push(" WHERE m.id IN ");
    bind_list(&mut query, &ids);
    let rows = query
        .build_query_as::<MessageRow>()
        .fetch_all(connection)
        .await?;
    let mut by_id: HashMap<_, _> = rows.into_iter().map(|row| (row.id.clone(), row)).collect();
    ids.iter()
        .map(|id| {
            let row = by_id
                .remove(id)
                .ok_or_else(|| anyhow::anyhow!("missing search result"))?;
            Ok(row.into_message()?)
        })
        .collect()
}

pub async fn search(
    pool: &SqlitePool,
    token: &str,
    query: MessageSearchQuery,
) -> Result<MessageSearchPage, MessageError> {
    let mut transaction = pool.begin().await?;
    auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    let search = Search::parse(query)?;
    if !search.channels.is_empty() {
        let mut query =
            QueryBuilder::<Sqlite>::new("SELECT 1 FROM channels WHERE kind = 'voice' AND id IN ");
        bind_list(&mut query, &search.channels);
        if query
            .build_query_scalar::<i64>()
            .fetch_optional(&mut *transaction)
            .await?
            .is_some()
        {
            return Err(MessageError::ChannelNotText);
        }
    }
    let (total_count, ids) = search.matched_ids(&mut transaction).await?;
    let next = search.offset + ids.len() as u32;
    let messages = hydrate(&mut transaction, ids).await?;
    transaction.commit().await?;
    let has_more = next < total_count;
    Ok(MessageSearchPage {
        messages,
        total_count,
        has_more,
        next_offset: (has_more && next <= MAX_SEARCH_OFFSET).then_some(next),
    })
}
