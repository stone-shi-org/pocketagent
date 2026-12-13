use pa_holder::cli::{help_text, parse_args, version_text, CliAction};
use pa_holder::handoff::run_local_self_test;
use pa_holder::log::Logger;
use pa_holder::server::HolderServer;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

static SHUTDOWN: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_shutdown_signal(_sig: libc::c_int) {
    SHUTDOWN.store(true, Ordering::Relaxed);
}

fn install_signal_handlers() {
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        libc::signal(libc::SIGTERM, handle_shutdown_signal as *const () as usize);
        libc::signal(libc::SIGINT, handle_shutdown_signal as *const () as usize);
    }
}

fn main() {
    let action = match parse_args(std::env::args()) {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("pa-holder: {msg}");
            eprintln!("Run 'pa-holder --help' for usage.");
            std::process::exit(2);
        }
    };

    match action {
        CliAction::PrintHelp => {
            print!("{}", help_text());
            return;
        }
        CliAction::PrintVersion => {
            println!("{}", version_text());
            return;
        }
        CliAction::SelfTest => match run_local_self_test() {
            Ok(report) => {
                println!(
                    "{}",
                    serde_json::to_string(&report).expect("serialize self-test report")
                );
                return;
            }
            Err(err) => {
                eprintln!("pa-holder self-test failed: {err}");
                std::process::exit(1);
            }
        },
        CliAction::Run(config) => {
            install_signal_handlers();
            let logger = Logger::stderr(config.log_level);
            let server = if let Some(handoff_fd) = config.handoff_fd {
                match HolderServer::restore_from_handoff(
                    &config,
                    handoff_fd,
                    config.listener_fd,
                    logger.clone(),
                ) {
                    Ok(s) => s,
                    Err(err) => {
                        logger.error(
                            "holder_handoff_import_failed",
                            serde_json::json!({
                                "socket": config.socket_path.to_string_lossy(),
                                "error": err.to_string(),
                            }),
                        );
                        match HolderServer::bind_after_failed_handoff(
                            &config,
                            config.listener_fd,
                            logger.clone(),
                        ) {
                            Ok(s) => s,
                            Err(bind_err) => {
                                logger.error(
                                    "holder_bind_failed",
                                    serde_json::json!({
                                        "socket": config.socket_path.to_string_lossy(),
                                        "error": bind_err.to_string(),
                                    }),
                                );
                                std::process::exit(1);
                            }
                        }
                    }
                }
            } else {
                match HolderServer::bind(&config, logger.clone()) {
                    Ok(s) => s,
                    Err(err) => {
                        logger.error(
                            "holder_bind_failed",
                            serde_json::json!({
                                "socket": config.socket_path.to_string_lossy(),
                                "error": err.to_string(),
                            }),
                        );
                        std::process::exit(1);
                    }
                }
            };

            let shutdown = Arc::new(AtomicBool::new(false));
            let shutdown_watcher = Arc::clone(&shutdown);
            std::thread::spawn(move || {
                while !SHUTDOWN.load(Ordering::Relaxed) {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                shutdown_watcher.store(true, Ordering::Relaxed);
            });

            if let Err(err) = server.run(shutdown) {
                logger.error(
                    "holder_run_failed",
                    serde_json::json!({ "error": err.to_string() }),
                );
                std::process::exit(1);
            }

            let code = server.shutdown_exit_code();
            if code != 0 {
                std::process::exit(code);
            }
        }
    }
}
