use anyhow::{Result, ensure};
use clap::{Parser, Subcommand};
use protocol::auth::Role;
use server::{
    Database,
    auth::{self, InviteFor},
    backup,
    config::Config,
    utc_iso,
};
use std::path::PathBuf;
use uuid::Uuid;

#[derive(Parser)]
#[command(about = "Manage Xeoncraft invitations, accounts, sessions and backups")]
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
    SetRole {
        #[arg(long)]
        user_id: Uuid,
        #[arg(long)]
        role: Role,
    },
    Sessions {
        #[arg(long)]
        user_id: Uuid,
    },
    RevokeSession {
        #[arg(long)]
        session_id: Uuid,
    },
    Backup {
        #[arg(long)]
        output: PathBuf,
    },
    Restore {
        #[arg(long)]
        input: PathBuf,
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
    let config = Config::from_env()?;
    let database = Database::open(&config);
    match cli.command {
        Command::Invite {
            action: Invite::Create { uses, ttl_minutes },
        } => {
            println!(
                "{}",
                auth::issue_code(
                    &database.await?.pool,
                    InviteFor::Registration { uses },
                    ttl_minutes
                )
                .await?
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
                auth::issue_code(
                    &database.await?.pool,
                    InviteFor::DeviceLogin { user_id },
                    ttl_minutes
                )
                .await?
            );
        }
        Command::Users => {
            for profile in auth::users(&database.await?.pool).await? {
                println!(
                    "{}\t{}\t{}\t{}",
                    profile.user.id,
                    profile.user.display_name,
                    profile.nickname,
                    profile.role.as_str()
                );
            }
        }
        Command::SetRole { user_id, role } => {
            ensure!(
                auth::set_role(&database.await?.pool, user_id, role).await?,
                "unknown user"
            );
        }
        Command::Sessions { user_id } => {
            for session in auth::sessions(&database.await?.pool, user_id).await? {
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
                auth::revoke_session(&database.await?.pool, session_id).await?,
                "unknown session"
            );
        }
        Command::Backup { output } => {
            println!("{}", backup::create(&config.db_path, &output).await?)
        }
        Command::Restore { input } => {
            println!("{}", backup::restore(&input, &config.db_path).await?)
        }
    }
    Ok(())
}
