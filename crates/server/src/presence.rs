use protocol::realtime::{ActivityMode, PublicActivity, ServerFrame};
use sqlx::SqlitePool;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex as StdMutex, Weak},
};
use tokio::sync::{Mutex, watch};
use uuid::Uuid;

#[derive(Default)]
struct Account {
    mode: ActivityMode,
    connections: usize,
    active: usize,
}

impl Account {
    fn public_activity(&self) -> Option<PublicActivity> {
        match self.mode {
            ActivityMode::Invisible => None,
            ActivityMode::DoNotDisturb => Some(PublicActivity::DoNotDisturb),
            ActivityMode::Online if self.active == 0 => Some(PublicActivity::Away),
            ActivityMode::Online => Some(PublicActivity::Online),
        }
    }
}

type Accounts = BTreeMap<Uuid, Account>;

#[derive(Clone, Default)]
pub(crate) struct Presence {
    accounts: watch::Sender<Accounts>,
    // Keep per-user connection registration and publication ordered with committed mode changes.
    user_locks: Arc<StdMutex<HashMap<Uuid, Weak<Mutex<()>>>>>,
}

impl Presence {
    pub(crate) fn connected(&self) -> Vec<Uuid> {
        self.accounts.borrow().keys().copied().collect()
    }

    fn user_lock(&self, user_id: Uuid) -> Arc<Mutex<()>> {
        let mut locks = self
            .user_locks
            .lock()
            .expect("presence lock table poisoned");
        locks.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = locks.get(&user_id).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(user_id, Arc::downgrade(&lock));
        lock
    }

    pub(crate) async fn connect(
        &self,
        pool: &SqlitePool,
        user_id: Uuid,
    ) -> sqlx::Result<Connection> {
        let lock = self.user_lock(user_id);
        let _guard = lock.lock().await;
        let stored: String = sqlx::query_scalar("SELECT activity_mode FROM users WHERE id = ?")
            .bind(user_id.to_string())
            .fetch_one(pool)
            .await?;
        let mode = match stored.as_str() {
            "invisible" => ActivityMode::Invisible,
            "do_not_disturb" => ActivityMode::DoNotDisturb,
            _ => ActivityMode::Online,
        };
        let updates = self.accounts.subscribe();
        self.accounts.send_modify(|accounts| {
            let account = accounts.entry(user_id).or_insert_with(|| Account {
                mode,
                ..Account::default()
            });
            account.connections += 1;
            account.active += 1;
        });
        Ok(Connection {
            presence: self.clone(),
            updates,
            user_id,
            idle: false,
        })
    }
}

pub(crate) struct Connection {
    presence: Presence,
    updates: watch::Receiver<Accounts>,
    user_id: Uuid,
    idle: bool,
}

#[derive(PartialEq, Eq)]
pub(crate) struct Snapshot {
    activity: BTreeMap<Uuid, PublicActivity>,
    own_mode: ActivityMode,
}

impl Snapshot {
    pub(crate) fn frame(&self) -> ServerFrame {
        ServerFrame::PresenceSnapshot {
            online_user_ids: self.activity.keys().copied().collect(),
            activity: Some(self.activity.clone()),
            own_mode: Some(self.own_mode),
        }
    }
}

impl Connection {
    pub(crate) fn snapshot(&mut self) -> Snapshot {
        let accounts = self.updates.borrow_and_update();
        Snapshot {
            activity: accounts
                .iter()
                .filter_map(|(id, account)| account.public_activity().map(|status| (*id, status)))
                .collect(),
            own_mode: accounts[&self.user_id].mode,
        }
    }

    pub(crate) async fn changed(&mut self) {
        self.updates
            .changed()
            .await
            .expect("presence sender retained");
    }

    pub(crate) fn set_idle(&mut self, idle: bool) {
        if self.idle == idle {
            return;
        }
        self.idle = idle;
        self.presence.accounts.send_if_modified(|accounts| {
            let account = accounts
                .get_mut(&self.user_id)
                .expect("registered connection");
            let previous = account.public_activity();
            if idle {
                account.active -= 1;
            } else {
                account.active += 1;
            }
            previous != account.public_activity()
        });
    }

    pub(crate) async fn set_mode(&self, pool: &SqlitePool, mode: ActivityMode) -> sqlx::Result<()> {
        let lock = self.presence.user_lock(self.user_id);
        let _guard = lock.lock().await;
        if self.presence.accounts.borrow()[&self.user_id].mode == mode {
            return Ok(());
        }
        let stored = match mode {
            ActivityMode::Online => "online",
            ActivityMode::Invisible => "invisible",
            ActivityMode::DoNotDisturb => "do_not_disturb",
        };
        sqlx::query("UPDATE users SET activity_mode = ? WHERE id = ?")
            .bind(stored)
            .bind(self.user_id.to_string())
            .execute(pool)
            .await?;
        self.presence.accounts.send_modify(|accounts| {
            accounts
                .get_mut(&self.user_id)
                .expect("registered connection")
                .mode = mode;
        });
        Ok(())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.presence.accounts.send_if_modified(|accounts| {
            let account = accounts
                .get_mut(&self.user_id)
                .expect("registered connection");
            let previous = account.public_activity();
            account.connections -= 1;
            if !self.idle {
                account.active -= 1;
            }
            if account.connections == 0 {
                accounts.remove(&self.user_id);
                return previous.is_some();
            }
            previous != account.public_activity()
        });
    }
}
