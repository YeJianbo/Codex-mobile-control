#[path = "../peer_mail.rs"]
mod peer_mail;
#[path = "../subagents.rs"]
mod subagents;

fn main() -> std::io::Result<()> {
    subagents::serve(
        &mut std::io::stdin().lock(),
        &mut std::io::BufWriter::new(std::io::stdout().lock()),
    )
}
