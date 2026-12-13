use anyhow::{Result, ensure};
use clap::{Parser, Subcommand};
use server::{
    Database,
    auth::{self, InviteFor},
    config::Config,
    utc_iso,
};
use uuid::Uuid;

#[derive(Parser)]
#[command(about = "Manage Xeoncraft invitations and sessions")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Invite {
        #[command(subcommand)]
        action: Invite,
    },
    LoginCode {
        #[command(subcommand)]
        action: LoginCode,
    },
    Users,
    Sessions {
        #[arg(long)]
        user_id: Uuid,
    },
    RevokeSession {
        #[arg(long)]
        session_id: Uuid,
    },
}

#[derive(Subcommand)]
enum Invite {
    Create {
        #[arg(long, default_value_t = 1)]
        uses: u32,
        #[arg(long, default_value_t = 1440)]
        ttl_minutes: u32,
    },
}

#[derive(Subcommand)]
enum LoginCode {
    Create {
        #[arg(long)]
        user_id: Uuid,
        #[arg(long, default_value_t = 15)]
        ttl_minutes: u32,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let db = Database::open(&Config::from_env()?).await?;
    match cli.command {
        Command::Invite {
            action: Invite::Create { uses, ttl_minutes },
        } => {
            println!(
                "{}",
                auth::issue_code(&db.pool, InviteFor::Registration { uses }, ttl_minutes).await?
            );
        }
        Command::LoginCode {
            action:
                LoginCode::Create {
                    user_id,
                    ttl_minutes,
                },
        } => {
            println!(
                "{}",
                auth::issue_code(&db.pool, InviteFor::DeviceLogin { user_id }, ttl_minutes).await?
            );
        }
        Command::Users => {
            for user in auth::users(&db.pool).await? {
                println!("{}\t{}", user.id, user.display_name);
            }
        }
        Command::Sessions { user_id } => {
            for session in auth::sessions(&db.pool, user_id).await? {
                let revoked = session
                    .revoked_at
                    .map(utc_iso)
                    .transpose()?
                    .unwrap_or_else(|| "-".into());
                println!(
                    "{}\t{}\t{}",
                    session.id,
                    utc_iso(session.expires_at)?,
                    revoked
                );
            }
        }
        Command::RevokeSession { session_id } => {
            ensure!(
                auth::revoke_session(&db.pool, session_id).await?,
                "unknown session"
            );
        }
    }
    Ok(())
}
