use clap::{Parser, Subcommand};
use skyreal_db::http::{Permission, ServerConfig, Token};
use skyreal_db::{Database, Error, Result, Value, json};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use tokio::net::TcpListener;

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[arg(short, long, default_value = "./data-rust", global = true)]
    path: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List the stored collections.
    Collections,
    /// Execute a collection method with positional JSON arguments.
    Call {
        collection: String,
        method: String,
        #[arg(default_value = "[]")]
        args: String,
    },
    /// Write a new backup outside the active data directory.
    Backup { file: PathBuf },
    /// Replace all collections with a verified Rust or legacy JS backup.
    Restore { file: PathBuf },
    /// Write a checkpoint and clear the WAL.
    Sync,
    /// Serve documents through the loopback HTTP API.
    Serve {
        #[arg(long, default_value = "127.0.0.1:4000")]
        bind: SocketAddr,
        #[arg(
            long,
            env = "SKYREAL_TOKEN",
            hide_env_values = true,
            conflicts_with = "allow_anonymous"
        )]
        token: Option<String>,
        #[arg(long)]
        allow_anonymous: bool,
        #[arg(long, value_delimiter = ',')]
        collections: Vec<String>,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(Cli::parse()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("skyreal-db: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn run(cli: Cli) -> Result<()> {
    let database = Database::open(cli.path)?;
    let output = match cli.command {
        Command::Collections => json!(database.list_collections()?),
        Command::Call {
            collection,
            method,
            args,
        } => {
            let args: Vec<Value> = serde_json::from_str(&args)?;
            database.collection(collection)?.call(&method, &args)?
        }
        Command::Backup { file } => {
            database.backup(file)?;
            json!({ "status": "backed up" })
        }
        Command::Restore { file } => {
            database.restore(file)?;
            json!({ "status": "restored" })
        }
        Command::Sync => {
            database.sync()?;
            json!({ "status": "checkpointed" })
        }
        Command::Serve {
            bind,
            token,
            allow_anonymous,
            collections,
        } => {
            if token.is_none() && !allow_anonymous {
                return Err(Error::Invalid(
                    "set SKYREAL_TOKEN or use --allow-anonymous".to_owned(),
                ));
            }
            let tokens = token
                .map(|token| Token::new(&token, vec![Permission::Admin], collections))
                .transpose()?
                .into_iter()
                .collect();
            if !bind.ip().is_loopback() {
                return Err(Error::Invalid("HTTP bind must be loopback".to_owned()));
            }
            let listener = TcpListener::bind(bind).await?;
            eprintln!("Skyreal DB listening on http://{}", listener.local_addr()?);
            skyreal_db::http::serve(
                listener,
                database.clone(),
                ServerConfig {
                    tokens,
                    allow_anonymous,
                    ..Default::default()
                },
                async {
                    let _ = tokio::signal::ctrl_c().await;
                },
            )
            .await?;
            database.sync()?;
            return Ok(());
        }
    };
    println!("{}", serde_json::to_string_pretty(&output)?);
    Ok(())
}
