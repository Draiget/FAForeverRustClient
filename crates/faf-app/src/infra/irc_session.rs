//! The IRC session state machine: what to do about each inbound line.
//!
//! Split out of `infra::irc` because it is the part worth testing and was the
//! part that could not be: it used to be an `async fn` that wrote to a socket
//! and awaited a channel, so exercising one `MODE` line meant standing up a
//! `Sink` and an `mpsc`. It is now pure: line in, [`Effect`] list out: and
//! `infra::irc` is left owning the socket and performing them.
//!
//! This is also the file that has already broken chat once: `CAP LS 302`
//! licenses the server to attach *values* to capabilities (`sasl=PLAIN`), so
//! matching raw tokens found no `sasl` and killed the handshake. That kind of
//! bug is invisible in a transport test and obvious in a table of lines.
//!
//! It stays in `faf-app` rather than moving to `faf-domain` for one concrete
//! reason: its output vocabulary is [`ChatUpdate`], a *port* type. Moving the
//! logic without moving that would invert the dependency; moving both would
//! make a port type part of the domain. The pure/IO seam is clean here: the
//! crate seam is not.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

use faf_domain::protocol::irc;
use faf_domain::state::{ChatMessageKind, ChatStatus, ChatUser};

use crate::ports::ChatUpdate;

/// Capabilities worth asking for. Anything the server does not offer is
/// dropped from the request rather than risking a `NAK`.
pub(crate) const WANTED_CAPS: [&str; 10] = [
    "sasl",
    "server-time",
    "message-tags",
    "multi-prefix",
    // FAF's Ergo keeps players "always on": one who disconnects stays in
    // every channel, marked away, and no PART or QUIT is sent for them. The
    // AWAY lines this asks for are the only sign they left (issue 743).
    "away-notify",
    // History arrives inside a `chathistory` batch only when this is on
    // (Ergo leaves the framing out otherwise), and the batch is how backfill
    // is told apart from live traffic.
    "batch",
    "draft/chathistory",
    "echo-message",
    "draft/message-redaction",
    "draft/event-playback",
];

mod history;
mod membership;
mod messages;
mod registration;
mod roster;

const MAX_REACTION_EVENTS: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Outgoing {
    Line(String),
    PrivateHistory(String),
    /// The history before the line with server id `before`, for scrolling up.
    EarlierHistory {
        channel: String,
        before: String,
    },
    ClosePrivate(String),
    Unreact {
        channel: String,
        msgid: String,
        emoji: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReactionEvent {
    id: String,
    channel: String,
    msgid: String,
    emoji: String,
    sender: String,
}

/// How much backlog to pull when a channel opens: enough to see what the
/// conversation is about, not a whole evening of #aeolus. Scrolling up loads
/// more ([`EARLIER_HISTORY_LINES`] at a time).
const CHANNEL_HISTORY_LINES: u32 = 200;

/// How much earlier history one scroll to the top asks for.
const EARLIER_HISTORY_LINES: u32 = 100;

/// How much backlog to pull when a private conversation opens. Kept at the
/// scrollback's own bound: these are the player's own conversations, and far
/// quieter than a channel.
const PRIVATE_HISTORY_LINES: u32 = 500;

/// Bound on the lines one history batch holds back until it ends. Twice the
/// largest request, so an honest server never reaches it; a batch that does
/// keeps its first lines and drops the rest.
const MAX_HELD_HISTORY: usize = 2 * PRIVATE_HISTORY_LINES as usize;

/// Why a single connection attempt ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionEnd {
    /// `disconnect()` was called: stop for good.
    Cancelled,
    /// The socket closed (or never opened). Retry.
    Dropped,
    /// Authentication was rejected. Retrying with the same token is pointless;
    /// stop and let the user re-login.
    AuthFailed,
}

/// Something the caller must do as a result of a line.
///
/// Ordered: the caller performs them in sequence, and stops at the first that
/// fails. That preserves the old code's behaviour, where a failed write or a
/// dropped consumer returned immediately from the middle of an arm.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Effect {
    /// A raw line to write to the socket.
    Send(String),
    /// An update to hand to the chat service.
    Emit(ChatUpdate),
    /// A chat message to emit. Kept separate from [`Self::Emit`] because the
    /// id and the fallback timestamp come from the caller, which owns the
    /// counter and the clock: neither belongs in a pure function.
    Message {
        channel: String,
        sender: String,
        content: String,
        kind: ChatMessageKind,
        /// `server-time` when the server sent one; otherwise the caller
        /// stamps it.
        timestamp: Option<String>,
        /// The server's IRCv3 `msgid`, empty when it tagged none. This is the
        /// only handle a reaction can be anchored to, so a message without one
        /// can never carry any.
        msgid: String,
        /// The `msgid` this line answers (`+draft/reply`), empty when it
        /// answers nothing.
        reply_to: String,
    },
    /// A conversation's history, whole: every message of one history batch,
    /// oldest first, handed over once the batch has ended.
    ///
    /// One update rather than one per line, so the chat view takes the
    /// backfill in at once instead of scrolling through it line by line as
    /// it arrives.
    History {
        channel: String,
        lines: Vec<HistoryLine>,
        /// Asked for by scrolling up: from before everything shown.
        earlier: bool,
        /// Whether the server may have more before these: it answered with
        /// as many lines as were asked for.
        more_before: bool,
    },
    /// Whether the server granted `message-tags`.
    ///
    /// Published because the send methods live outside this state machine and
    /// must not emit a tagged line the server will reject: an untagged
    /// `TAGMSG` carries nothing, and a rejected one is a wasted round trip on
    /// every keystroke.
    TagsEnabled(bool),
    EchoEnabled(bool),
    /// Our nick changed. Published so the rest of the client can see it.
    NickChanged(String),
    /// Stop trying to rejoin a channel: we were kicked from it.
    ForgetChannel(String),
    /// End the session.
    Stop(SessionEnd),
}

impl Effect {
    fn info(
        channel: &str,
        sender: &str,
        content: impl Into<String>,
        timestamp: Option<&str>,
    ) -> Self {
        Self::Message {
            channel: channel.to_string(),
            sender: sender.to_string(),
            content: content.into(),
            kind: ChatMessageKind::Info,
            timestamp: timestamp.map(str::to_string),
            // Client-side commentary is not a server message and has no id,
            // so nothing can react to it. That is the correct outcome.
            msgid: String::new(),
            reply_to: String::new(),
        }
    }
}

/// One message of an [`Effect::History`]: an [`Effect::Message`] without its
/// channel, which the batch names once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HistoryLine {
    pub sender: String,
    pub content: String,
    pub kind: ChatMessageKind,
    pub timestamp: Option<String>,
    pub msgid: String,
    pub reply_to: String,
}

/// The connection's inputs that do not change while it runs.
pub(crate) struct SessionContext {
    pub username: String,
    pub sasl_token: String,
    /// Channels to join once registered. A snapshot: the live set is owned by
    /// the client and can change under us, which is exactly why the pure
    /// function gets a copy.
    pub wanted_channels: Vec<String>,
}

/// Mutable state of one connection: who we are, and who is in what.
pub(crate) struct SessionState {
    pub nick: String,
    /// Confirmed rosters, `channel -> (nick -> elevation)`.
    pub rosters: HashMap<String, BTreeMap<String, String>>,
    /// Names accumulated from `353` replies, flushed to `rosters` on `366`.
    pub pending_names: HashMap<String, BTreeMap<String, String>>,
    /// Nicks the server reports as away, lowercased.
    ///
    /// On FAF's chat server that means disconnected: an always-on account
    /// stays in its channels after its last connection closes and is marked
    /// away instead of parting (issue 743). They stay in [`Self::rosters`],
    /// which is the server's view, and are left out of every roster handed
    /// to the client, which shows who is there. No FAF client sets away by
    /// hand, so nobody connected is hidden by this.
    pub away: BTreeSet<String>,
    /// Capabilities the server granted.
    pub caps: BTreeSet<String>,
    /// Capabilities the server advertised, accumulated across `CAP LS` lines.
    pub offered_caps: BTreeSet<String>,
    /// Channels we've already asked history for, so a rejoin doesn't duplicate
    /// the backfill (the Python client keeps the same set).
    pub history_asked: BTreeSet<String>,
    /// Set once we've fallen back to requesting `sasl` alone after a NAK, so a
    /// second NAK is treated as fatal instead of looping.
    pub sasl_only_retry: bool,
    pub registered: bool,
    reaction_events: VecDeque<ReactionEvent>,
    redacted: VecDeque<String>,
    /// Open history batches, each to the outermost history batch it sits in
    /// (itself for that one). Event playback can nest a batch, a multiline
    /// message say, inside the history it replays.
    history_batches: BTreeMap<String, String>,
    /// What each open outermost history batch has produced so far, handed
    /// over when it ends. See [`handle_line`].
    history_held: BTreeMap<String, Vec<Effect>>,
    /// History asked for and not answered yet, by lowercased target.
    history_requests: BTreeMap<String, HistoryRequest>,
    /// What each open outermost history batch answers.
    history_answers: BTreeMap<String, HistoryAnswer>,
}

/// One `CHATHISTORY` request still waiting for its batch.
#[derive(Debug, Clone)]
struct HistoryRequest {
    /// The conversation as the client named it, so an empty answer lands in
    /// the conversation that asked and not in one spelled the server's way.
    channel: String,
    earlier: bool,
    limit: u32,
}

/// The request an open history batch answers, and how many lines it has
/// brought so far.
#[derive(Debug, Clone)]
struct HistoryAnswer {
    request: HistoryRequest,
    lines: u32,
}

impl SessionState {
    pub fn new(nick: String) -> Self {
        Self {
            nick,
            rosters: HashMap::new(),
            pending_names: HashMap::new(),
            away: BTreeSet::new(),
            caps: BTreeSet::new(),
            offered_caps: BTreeSet::new(),
            history_asked: BTreeSet::new(),
            sasl_only_retry: false,
            registered: false,
            reaction_events: VecDeque::new(),
            redacted: VecDeque::new(),
            history_batches: BTreeMap::new(),
            history_held: BTreeMap::new(),
            history_requests: BTreeMap::new(),
            history_answers: BTreeMap::new(),
        }
    }

    pub fn is_me(&self, nick: &str) -> bool {
        nick.eq_ignore_ascii_case(&self.nick)
    }

    fn is_away(&self, nick: &str) -> bool {
        self.away.contains(&nick.to_ascii_lowercase())
    }

    /// A channel's members as the client shows them: everyone, the away
    /// marked as such (issue 835; they were left out entirely until then).
    fn visible_users(&self, channel: &str) -> Vec<ChatUser> {
        self.rosters
            .get(channel)
            .map(|roster| {
                roster
                    .iter()
                    .map(|(name, elevation)| {
                        ChatUser::new(name, elevation).with_away(self.is_away(name))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Mark `nick` away or back, and say so in every channel it is in, quietly:
    /// the member is sent again with the new mark. Nothing is emitted when
    /// nothing changed.
    fn set_away(&mut self, nick: &str, away: bool) -> Vec<Effect> {
        let key = nick.to_ascii_lowercase();
        let changed = if away {
            self.away.insert(key)
        } else {
            self.away.remove(&key)
        };
        if !changed || self.is_me(nick) {
            return Vec::new();
        }
        self.channels_with(nick)
            .into_iter()
            .map(|channel| {
                let elevation = self.rosters[&channel][nick].clone();
                Effect::Emit(ChatUpdate::UserJoined {
                    channel,
                    user: ChatUser::new(nick, &elevation).with_away(away),
                })
            })
            .collect()
    }

    /// Every channel a nick is currently in: needed by `QUIT` and `NICK`,
    /// which arrive without a channel.
    fn channels_with(&self, nick: &str) -> Vec<String> {
        let mut found: Vec<String> = self
            .rosters
            .iter()
            .filter(|(_, roster)| roster.contains_key(nick))
            .map(|(channel, _)| channel.clone())
            .collect();
        // `HashMap` iteration order is arbitrary; without this a QUIT would
        // emit its per-channel updates in a different order every run, which
        // makes the behaviour untestable and the UI's ordering luck.
        found.sort();
        found
    }
}

/// Membership, identity and channel-state changes, which only mean something
/// when they happen now. See [`handle_line`].
const REPLAY_ONLY_IN_LIVE: [&str; 11] = [
    "JOIN", "PART", "QUIT", "KICK", "NICK", "MODE", "TOPIC", "AWAY", "CHGHOST", "SETNAME",
    "ACCOUNT",
];

/// Whether `line` arrived inside a history batch, directly or nested.
fn in_history_batch(line: &irc::IrcLine, state: &SessionState) -> bool {
    line.tag("batch")
        .is_some_and(|batch| state.history_batches.contains_key(batch))
}

fn request_history(channel: &str, state: &mut SessionState) -> Vec<Effect> {
    // A private conversation's backfill is only safe with batch framing: an
    // unframed old message reads as a new one, and a private message alerts.
    // Channels have always asked, and their overlap with what is already on
    // screen is dropped further on.
    let private_without_framing = !channel.starts_with('#') && !state.caps.contains("batch");
    if !state.registered
        || !state.caps.contains("draft/chathistory")
        || private_without_framing
        || !state.history_asked.insert(channel.to_ascii_lowercase())
    {
        return Vec::new();
    }
    let limit = latest_history_lines(channel);
    state.history_requests.insert(
        channel.to_ascii_lowercase(),
        HistoryRequest {
            channel: channel.to_string(),
            earlier: false,
            limit,
        },
    );
    vec![Effect::Send(irc::format_line(
        "CHATHISTORY",
        &["LATEST", channel, "*", &limit.to_string()],
    ))]
}

/// How many lines opening `channel` asks for.
fn latest_history_lines(channel: &str) -> u32 {
    if channel.starts_with('#') {
        CHANNEL_HISTORY_LINES
    } else {
        PRIVATE_HISTORY_LINES
    }
}

/// Ask for the history before the line with server id `before`.
///
/// Only with batch framing: the answer has to be told apart from live lines,
/// and an empty batch is how the server says there is nothing earlier. Both
/// names end up inside the request line, so anything that could split it is
/// refused rather than sent.
fn request_earlier_history(channel: &str, before: &str, state: &mut SessionState) -> Vec<Effect> {
    let splits =
        |text: &str| text.is_empty() || text.starts_with(':') || text.contains(char::is_whitespace);
    if !state.registered
        || !state.caps.contains("draft/chathistory")
        || !state.caps.contains("batch")
        || splits(channel)
        || splits(before)
    {
        return Vec::new();
    }
    state.history_requests.insert(
        channel.to_ascii_lowercase(),
        HistoryRequest {
            channel: channel.to_string(),
            earlier: true,
            limit: EARLIER_HISTORY_LINES,
        },
    );
    vec![Effect::Send(irc::format_line(
        "CHATHISTORY",
        &[
            "BEFORE",
            channel,
            &format!("msgid={before}"),
            &EARLIER_HISTORY_LINES.to_string(),
        ],
    ))]
}

pub(crate) fn outgoing(frame: Outgoing, state: &mut SessionState) -> Vec<Effect> {
    match frame {
        Outgoing::Line(line) => vec![Effect::Send(line)],
        Outgoing::PrivateHistory(channel) => request_history(&channel, state),
        Outgoing::EarlierHistory { channel, before } => {
            request_earlier_history(&channel, &before, state)
        }
        Outgoing::ClosePrivate(channel) => {
            state.history_asked.remove(&channel.to_ascii_lowercase());
            Vec::new()
        }
        Outgoing::Unreact {
            channel,
            msgid,
            emoji,
        } => {
            if state.caps.contains("draft/message-redaction") && state.caps.contains("echo-message")
            {
                let ids: Vec<String> = state
                    .reaction_events
                    .iter()
                    .filter(|event| {
                        event.channel.eq_ignore_ascii_case(&channel)
                            && event.msgid == msgid
                            && event.emoji == emoji
                            && state.is_me(&event.sender)
                    })
                    .map(|event| event.id.clone())
                    .collect();
                ids.into_iter()
                    .map(|id| Effect::Send(irc::format_line("REDACT", &[&channel, &id])))
                    .collect()
            } else if state.caps.contains("message-tags") {
                // Compatibility with older Rust clients on servers without
                // standard redaction support. FAF uses the REDACT path above.
                vec![
                    Effect::Send(irc::format_tagged_line(
                        &[("+draft/reply", &msgid), ("+draft/unreact", &emoji)],
                        "TAGMSG",
                        &[&channel],
                    )),
                    Effect::Emit(ChatUpdate::ReactionRemoved {
                        channel,
                        msgid,
                        emoji,
                        sender: state.nick.clone(),
                    }),
                ]
            } else {
                Vec::new()
            }
        }
    }
}

fn conversation(target: &str, sender: &str, state: &SessionState) -> String {
    if target.starts_with('#') || state.is_me(sender) {
        target.to_string()
    } else {
        sender.to_string()
    }
}

/// Decide what one inbound line means.
///
/// Mutates `state` and returns the effects the caller must perform. Note that
/// the state is updated *fully* before any effect runs, where the old code
/// interleaved them; the difference is only observable when an effect fails,
/// which means the session is ending and this state is about to be dropped.
///
/// What a history batch produces is held back until the batch ends, then
/// handed over at once: its messages as one [`Effect::History`] per
/// conversation, followed by the rest (reactions and redactions), which all
/// refer to messages before them. Applied line by line as they arrived, a
/// backfill of hundreds of lines scrolled the open channel through all of
/// them.
pub(crate) fn handle_line(
    line: &irc::IrcLine,
    state: &mut SessionState,
    ctx: &SessionContext,
) -> Vec<Effect> {
    // Both read before the line is applied, which opens or closes batches.
    let held_by = line
        .tag("batch")
        .and_then(|batch| state.history_batches.get(batch))
        .cloned();
    let ending = (line.command == "BATCH")
        .then(|| {
            line.params
                .first()
                .and_then(|batch| batch.strip_prefix('-'))
        })
        .flatten()
        .filter(|id| {
            state
                .history_batches
                .get(*id)
                .is_some_and(|root| root == id)
        })
        .map(str::to_string);

    let mut effects = decide_line(line, state, ctx);
    if let Some(root) = held_by {
        if line.command != "BATCH" {
            if let Some(answer) = state.history_answers.get_mut(&root) {
                answer.lines = answer.lines.saturating_add(1);
            }
        }
        let (live, held): (Vec<_>, Vec<_>) = effects
            .into_iter()
            .partition(|effect| !matches!(effect, Effect::Message { .. } | Effect::Emit(_)));
        let pending = state.history_held.entry(root).or_default();
        let room = MAX_HELD_HISTORY.saturating_sub(pending.len());
        pending.extend(held.into_iter().take(room));
        effects = live;
    }
    if let Some(root) = ending {
        let held = state.history_held.remove(&root).unwrap_or_default();
        let answer = state.history_answers.remove(&root);
        let mut released = release_history(held, answer);
        released.append(&mut effects);
        effects = released;
    }
    effects
}

/// A finished history batch's effects, in the order [`handle_line`] hands
/// them over: one [`Effect::History`] per conversation, in the order each
/// first appeared, then everything else as it came.
///
/// An answer without a single message still says so, for the conversation
/// that asked: that is how scrolling up learns there is nothing earlier.
fn release_history(held: Vec<Effect>, answer: Option<HistoryAnswer>) -> Vec<Effect> {
    let earlier = answer.as_ref().is_some_and(|answer| answer.request.earlier);
    // Counted in lines the server sent, replayed joins and parts included,
    // because its limit counts those too.
    let more_before = answer
        .as_ref()
        .is_none_or(|answer| answer.lines >= answer.request.limit);
    let mut histories: Vec<(String, Vec<HistoryLine>)> = Vec::new();
    let mut rest = Vec::new();
    for effect in held {
        let Effect::Message {
            channel,
            sender,
            content,
            kind,
            timestamp,
            msgid,
            reply_to,
        } = effect
        else {
            rest.push(effect);
            continue;
        };
        let line = HistoryLine {
            sender,
            content,
            kind,
            timestamp,
            msgid,
            reply_to,
        };
        match histories.iter_mut().find(|(name, _)| *name == channel) {
            Some((_, lines)) => lines.push(line),
            None => histories.push((channel, vec![line])),
        }
    }
    if histories.is_empty() {
        if let Some(answer) = answer {
            histories.push((answer.request.channel, Vec::new()));
        }
    }
    histories
        .into_iter()
        .map(|(channel, lines)| Effect::History {
            channel,
            lines,
            earlier,
            more_before,
        })
        .chain(rest)
        .collect()
}

fn decide_line(line: &irc::IrcLine, state: &mut SessionState, ctx: &SessionContext) -> Vec<Effect> {
    // Event playback replays joins, parts, renames and mode or topic changes
    // from the past. They describe who was where then, not now: applied, a
    // replayed part of our own closed the open channel and a replayed rename
    // gave us our old nick back. Messages, reactions and redactions in
    // history are still handled below.
    if in_history_batch(line, state) && REPLAY_ONLY_IN_LIVE.contains(&line.command.as_str()) {
        return vec![];
    }

    match line.command.as_str() {
        "BATCH" => history::decide(line, state),
        "PING" | "PONG" | "CAP" | "AUTHENTICATE" | "903" | "904" | "905" | "433" | "001" => {
            registration::decide(line, state, ctx)
        }
        "JOIN" | "PART" | "KICK" | "QUIT" | "NICK" => membership::decide(line, state),
        "353" | "366" | "352" | "315" | "AWAY" | "332" | "331" | "TOPIC" | "MODE" => {
            roster::decide(line, state)
        }
        "PRIVMSG" | "NOTICE" | "TAGMSG" | "REDACT" => messages::decide(line, state),
        "403" | "405" | "435" | "437" | "471" | "473" | "474" | "475" | "476" | "477" | "479"
        | "480" | "485" => {
            tracing::warn!(
                numeric = %line.command,
                channel = %line.params.get(1).map(String::as_str).unwrap_or_default(),
                reason = %line.params.last().map(String::as_str).unwrap_or_default(),
                "the chat server refused a channel command",
            );
            vec![]
        }
        _ => vec![],
    }
}

/// Capability *names* from a `CAP LS`/`CAP ACK` list.
///
/// `CAP LS 302` licenses the server to attach values, so Ergochat answers with
/// `sasl=PLAIN,EXTERNAL draft/chathistory=...` rather than bare names. Matching
/// the raw tokens against [`WANTED_CAPS`] therefore finds nothing: including
/// `sasl`, which aborts the handshake. Everything after the first `=` is the
/// value and is dropped here.
pub(crate) fn capability_names(list: &str) -> impl Iterator<Item = String> + '_ {
    list.split_whitespace().map(|cap| {
        cap.split_once('=')
            .map_or(cap, |(name, _)| name)
            .to_string()
    })
}

/// Pair each membership mode in a `MODE` change with the nick it applies to.
///
/// `MODE #chan +oo-v a b c` carries one argument per parameterised mode, in
/// order. Only `qaohv` (the modes that map to a visible prefix) are returned;
/// the others still consume their argument so the pairing stays aligned.
pub(crate) fn membership_mode_changes(modes: &str, args: &[String]) -> Vec<(String, String)> {
    /// Modes that always take an argument, whether set or cleared.
    const ARG_ALWAYS: &str = "qaohvbeIk";
    /// Modes that take an argument only when being set.
    const ARG_WHEN_SET: &str = "lfj";

    let mut changes: Vec<(String, String)> = Vec::new();
    let mut next_arg = args.iter();
    let mut adding = true;

    for c in modes.chars() {
        match c {
            '+' => adding = true,
            '-' => adding = false,
            _ => {
                let takes_arg = ARG_ALWAYS.contains(c) || (adding && ARG_WHEN_SET.contains(c));
                if !takes_arg {
                    continue;
                }
                let Some(arg) = next_arg.next() else { break };
                if !"qaohv".contains(c) {
                    continue;
                }
                let sign = if adding { '+' } else { '-' };
                match changes.iter_mut().find(|(nick, _)| nick == arg) {
                    Some((_, acc)) => {
                        acc.push(sign);
                        acc.push(c);
                    }
                    None => changes.push((arg.clone(), format!("{sign}{c}"))),
                }
            }
        }
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> SessionContext {
        SessionContext {
            username: "Ada".into(),
            sasl_token: "tok".into(),
            wanted_channels: vec!["#aeolus".into()],
        }
    }

    /// Parse a raw line and hand it to the state machine.
    fn run(state: &mut SessionState, raw: &str) -> Vec<Effect> {
        let line = irc::parse_line(raw).unwrap_or_else(|| panic!("unparseable line: {raw}"));
        handle_line(&line, state, &ctx())
    }

    fn registered() -> SessionState {
        let mut state = SessionState::new("Ada".into());
        state.registered = true;
        state.caps.insert("draft/chathistory".into());
        state
    }

    fn sent(effects: &[Effect]) -> Vec<String> {
        effects
            .iter()
            .filter_map(|e| match e {
                Effect::Send(line) => Some(line.trim_end().to_string()),
                _ => None,
            })
            .collect()
    }

    fn emitted(effects: &[Effect]) -> Vec<&ChatUpdate> {
        effects
            .iter()
            .filter_map(|e| match e {
                Effect::Emit(update) => Some(update),
                _ => None,
            })
            .collect()
    }

    // ── handshake ────────────────────────────────────────────────────────

    #[test]
    fn a_ping_is_answered_with_its_payload() {
        let mut state = registered();
        assert_eq!(sent(&run(&mut state, "PING :abc123")), vec!["PONG abc123"]);
    }

    #[test]
    fn cap_ls_requests_only_what_the_server_offered() {
        // Asking for a capability the server lacks gets the *whole* request
        // NAK'd, taking `sasl` down with it.
        let mut state = SessionState::new("Ada".into());
        let effects = run(&mut state, ":srv CAP * LS :sasl server-time multi-prefix");
        let request = sent(&effects).join(" ");
        assert!(request.contains("sasl"));
        assert!(request.contains("server-time"));
        assert!(request.contains("multi-prefix"));
        assert!(
            !request.contains("draft/chathistory"),
            "not offered, must not be requested: {request}"
        );
    }

    #[test]
    fn cap_ls_302_values_are_stripped_before_matching() {
        // The regression that killed live chat: `CAP LS 302` lets the server
        // answer `sasl=PLAIN,EXTERNAL`, and matching raw tokens finds no
        // `sasl` at all.
        let mut state = SessionState::new("Ada".into());
        let effects = run(
            &mut state,
            ":srv CAP * LS :multi-prefix sasl=PLAIN,EXTERNAL draft/chathistory=1000 server-time",
        );
        assert!(state.offered_caps.contains("sasl"));
        let request = sent(&effects).join(" ");
        assert!(request.contains("sasl"), "got: {request}");
        assert!(
            !request.contains("PLAIN"),
            "the value must not be sent back"
        );
    }

    #[test]
    fn a_continued_cap_ls_waits_for_the_final_line() {
        // `CAP * LS * :<caps>` means more is coming. Requesting after the
        // first line would ask for half the list.
        let mut state = SessionState::new("Ada".into());
        let first = run(&mut state, ":srv CAP * LS * :multi-prefix");
        assert!(sent(&first).is_empty(), "must not request yet");
        assert!(state.offered_caps.contains("multi-prefix"));

        let second = run(&mut state, ":srv CAP * LS :sasl");
        assert_eq!(sent(&second).len(), 1, "now it requests");
        assert!(state.offered_caps.contains("multi-prefix"), "accumulated");
    }

    #[test]
    fn a_server_without_sasl_ends_the_session_rather_than_hanging() {
        let mut state = SessionState::new("Ada".into());
        let effects = run(&mut state, ":srv CAP * LS :multi-prefix server-time");
        assert_eq!(effects, vec![Effect::Stop(SessionEnd::AuthFailed)]);
    }

    #[test]
    fn a_cap_nak_falls_back_to_bare_sasl_once_then_gives_up() {
        // An optional capability must never cost the connection.
        let mut state = SessionState::new("Ada".into());
        let first = run(&mut state, ":srv CAP * NAK :sasl draft/chathistory");
        assert_eq!(sent(&first), vec!["CAP REQ sasl"]);
        assert!(state.sasl_only_retry);

        // A second NAK means even bare sasl was refused: that is fatal.
        let second = run(&mut state, ":srv CAP * NAK :sasl");
        assert_eq!(second, vec![Effect::Stop(SessionEnd::AuthFailed)]);
    }

    #[test]
    fn cap_ack_starts_the_sasl_exchange() {
        let mut state = SessionState::new("Ada".into());
        let effects = run(&mut state, ":srv CAP * ACK :sasl server-time");
        assert_eq!(sent(&effects), vec!["AUTHENTICATE PLAIN"]);
        assert!(state.caps.contains("sasl"));
    }

    #[test]
    fn the_authenticate_challenge_sends_the_token_payload() {
        let mut state = SessionState::new("Ada".into());
        let effects = run(&mut state, "AUTHENTICATE +");
        let line = sent(&effects).join("");
        assert!(line.starts_with("AUTHENTICATE "));
        let expected = irc::sasl_plain_payload("", "Ada", "token:tok");
        assert!(line.contains(&expected));
    }

    #[test]
    fn sasl_success_registers() {
        let mut state = SessionState::new("Ada".into());
        assert_eq!(
            sent(&run(&mut state, ":srv 903 * :SASL successful")),
            vec!["CAP END", "NICK Ada", "USER Ada 0 * Ada"]
        );
    }

    #[test]
    fn sasl_failure_ends_the_session() {
        for code in ["904", "905"] {
            let mut state = SessionState::new("Ada".into());
            assert_eq!(
                run(&mut state, &format!(":srv {code} * :bad password")),
                vec![Effect::Stop(SessionEnd::AuthFailed)],
                "{code}"
            );
        }
    }

    #[test]
    fn a_taken_nick_is_retried_with_an_underscore() {
        let mut state = SessionState::new("Ada".into());
        let effects = run(&mut state, ":srv 433 * Ada :Nickname is already in use");
        assert_eq!(state.nick, "Ada_");
        assert!(effects.contains(&Effect::NickChanged("Ada_".into())));
        assert_eq!(sent(&effects), vec!["NICK Ada_"]);
    }

    #[test]
    fn welcome_takes_the_servers_nick_and_joins_every_wanted_channel() {
        let mut state = SessionState::new("Ada".into());
        let effects = run(&mut state, ":srv 001 Ada_ :Welcome");
        assert_eq!(state.nick, "Ada_", "the server's idea of our nick wins");
        assert!(state.registered);
        assert!(effects.contains(&Effect::NickChanged("Ada_".into())));
        assert_eq!(
            emitted(&effects),
            vec![&ChatUpdate::Status(ChatStatus::Connected, "Ada_".into())]
        );
        assert_eq!(sent(&effects), vec!["JOIN #aeolus"]);
    }

    // ── rosters ──────────────────────────────────────────────────────────

    #[test]
    fn names_accumulate_then_flush_on_end_of_names() {
        let mut state = registered();
        let during = run(&mut state, ":srv 353 Ada = #aeolus :@Bob +Cid Dee");
        assert!(
            emitted(&during).is_empty(),
            "nothing is published until 366: a half roster would flicker"
        );

        let effects = run(&mut state, ":srv 366 Ada #aeolus :End of /NAMES");
        let ChatUpdate::Users { channel, users } = emitted(&effects)[0] else {
            panic!("expected a roster");
        };
        assert_eq!(channel, "#aeolus");
        assert_eq!(users.len(), 3);
        let bob = users.iter().find(|u| u.name == "Bob").unwrap();
        assert_eq!(bob.elevation, "@", "the prefix becomes elevation");
        assert!(state.pending_names.is_empty(), "flushed");
        assert_eq!(state.rosters["#aeolus"].len(), 3);
    }

    fn names(update: &ChatUpdate) -> Vec<&str> {
        let ChatUpdate::Users { users, .. } = update else {
            panic!("expected a roster, got {update:?}");
        };
        users.iter().map(|user| user.name.as_str()).collect()
    }

    /// Issue 743: FAF's chat server keeps a disconnected player in the
    /// channel, marked away. WHO finds those already gone when we join, and
    /// they are listed as away (issue 835).
    #[test]
    fn players_away_when_we_join_are_marked_away() {
        let mut state = registered();
        state.caps.insert("away-notify".into());
        run(&mut state, ":srv 353 Ada = #aeolus :@Bob Cid Dee");
        let end = run(&mut state, ":srv 366 Ada #aeolus :End of /NAMES");
        assert_eq!(sent(&end), vec!["WHO #aeolus"]);

        assert!(emitted(&run(
            &mut state,
            ":srv 352 Ada #aeolus u h srv Bob H@ :0 Bob"
        ))
        .is_empty());
        run(&mut state, ":srv 352 Ada #aeolus u h srv Cid G :0 Cid");
        run(&mut state, ":srv 352 Ada #aeolus u h srv Dee H :0 Dee");
        let done = run(&mut state, ":srv 315 Ada #aeolus :End of WHO list");
        assert_eq!(names(emitted(&done)[0]), vec!["Bob", "Cid", "Dee"]);
        let ChatUpdate::Users { users, .. } = emitted(&done)[0] else {
            unreachable!()
        };
        let away: Vec<&str> = users
            .iter()
            .filter(|user| user.away)
            .map(|user| user.name.as_str())
            .collect();
        assert_eq!(away, vec!["Cid"]);
        // The server's view is kept whole, for when Cid comes back.
        assert_eq!(state.rosters["#aeolus"].len(), 3);
    }

    #[test]
    fn going_away_and_coming_back_change_the_mark() {
        let mut state = registered();
        state.caps.insert("away-notify".into());
        run(&mut state, ":srv 353 Ada = #aeolus :@Bob Cid");
        run(&mut state, ":srv 366 Ada #aeolus :End of /NAMES");

        let gone = run(&mut state, ":Bob!u@h AWAY :User is currently disconnected");
        assert_eq!(
            emitted(&gone),
            vec![&ChatUpdate::UserJoined {
                channel: "#aeolus".into(),
                user: ChatUser::new("Bob", "@").with_away(true),
            }]
        );
        // Quietly: a disconnect is not a line in the conversation.
        assert!(!gone.iter().any(|e| matches!(e, Effect::Message { .. })));
        // Said twice, changed once.
        assert!(emitted(&run(&mut state, ":Bob!u@h AWAY :still gone")).is_empty());

        let back = run(&mut state, ":Bob!u@h AWAY");
        assert_eq!(
            emitted(&back),
            vec![&ChatUpdate::UserJoined {
                channel: "#aeolus".into(),
                user: ChatUser::new("Bob", "@"),
            }]
        );
    }

    #[test]
    fn without_away_notify_no_who_is_sent() {
        let mut state = registered();
        run(&mut state, ":srv 353 Ada = #aeolus :Bob");
        let end = run(&mut state, ":srv 366 Ada #aeolus :End of /NAMES");
        assert!(sent(&end).is_empty());
    }

    #[test]
    fn joining_ourselves_opens_the_channel_and_backfills_once() {
        let mut state = registered();
        let first = run(&mut state, ":Ada!u@h JOIN #uef");
        assert!(emitted(&first).contains(&&ChatUpdate::ChannelJoined("#uef".into())));
        assert_eq!(
            sent(&first),
            vec!["CHATHISTORY LATEST #uef * 200"],
            "the tab must not open empty"
        );

        // A rejoin must not duplicate the backfill.
        let again = run(&mut state, ":Ada!u@h JOIN #uef");
        assert!(sent(&again).is_empty());
    }

    #[test]
    fn someone_else_joining_lands_in_the_roster_with_a_notice() {
        let mut state = registered();
        run(&mut state, ":Ada!u@h JOIN #uef");
        let effects = run(&mut state, ":Bob!u@h JOIN #uef");

        assert!(state.rosters["#uef"].contains_key("Bob"));
        assert!(emitted(&effects).iter().any(|u| matches!(
            u,
            ChatUpdate::UserJoined { channel, user } if channel == "#uef" && user.name == "Bob"
        )));
        assert!(effects.iter().any(|e| matches!(
            e,
            Effect::Message { content, kind, .. }
                if content == "joined the channel." && *kind == ChatMessageKind::Info
        )));
    }

    #[test]
    fn our_own_part_closes_the_channel_and_forgets_its_backfill() {
        let mut state = registered();
        run(&mut state, ":Ada!u@h JOIN #uef");
        let effects = run(&mut state, ":Ada!u@h PART #uef");

        assert!(emitted(&effects).contains(&&ChatUpdate::ChannelLeft("#uef".into())));
        assert!(!state.rosters.contains_key("#uef"));
        assert!(
            !state.history_asked.contains("#uef"),
            "rejoining must backfill again"
        );
    }

    #[test]
    fn being_kicked_stops_us_rejoining_but_parting_does_not() {
        // The distinction matters: a PART is usually our own doing and the
        // channel stays in the wanted set for the next reconnect, while a
        // KICK must not be undone automatically.
        let mut state = registered();
        run(&mut state, ":Ada!u@h JOIN #uef");
        let parted = run(&mut state, ":Ada!u@h PART #uef");
        assert!(!parted.iter().any(|e| matches!(e, Effect::ForgetChannel(_))));

        run(&mut state, ":Ada!u@h JOIN #uef");
        let kicked = run(&mut state, ":Op!u@h KICK #uef Ada :behave");
        assert!(kicked.contains(&Effect::ForgetChannel("#uef".into())));
    }

    #[test]
    fn a_quit_is_reported_in_every_channel_the_nick_was_in() {
        let mut state = registered();
        for channel in ["#a", "#b"] {
            run(&mut state, &format!(":Ada!u@h JOIN {channel}"));
            run(&mut state, &format!(":Bob!u@h JOIN {channel}"));
        }
        let effects = run(&mut state, ":Bob!u@h QUIT :Connection reset");

        let leaves: Vec<&ChatUpdate> = emitted(&effects)
            .into_iter()
            .filter(|u| matches!(u, ChatUpdate::UserLeft { .. }))
            .collect();
        assert_eq!(leaves.len(), 2, "one per channel");
        assert!(!state.rosters["#a"].contains_key("Bob"));
        assert!(!state.rosters["#b"].contains_key("Bob"));
        assert!(effects.iter().any(|e| matches!(
            e,
            Effect::Message { content, .. } if content == "quit: Connection reset"
        )));
    }

    #[test]
    fn a_default_quit_message_is_silenced() {
        // Servers echo "Quit: <nick>", which tells the reader nothing.
        let mut state = registered();
        run(&mut state, ":Ada!u@h JOIN #a");
        run(&mut state, ":Bob!u@h JOIN #a");
        let effects = run(&mut state, ":Bob!u@h QUIT :Quit: Bob");
        assert!(effects.iter().any(|e| matches!(
            e,
            Effect::Message { content, .. } if content == "quit."
        )));
    }

    #[test]
    fn a_rename_updates_every_roster_and_our_own_nick() {
        let mut state = registered();
        run(&mut state, ":Ada!u@h JOIN #a");
        run(&mut state, ":Bob!u@h JOIN #a");

        let effects = run(&mut state, ":Bob!u@h NICK Bobby");
        assert!(state.rosters["#a"].contains_key("Bobby"));
        assert!(!state.rosters["#a"].contains_key("Bob"));
        assert!(
            !effects.iter().any(|e| matches!(e, Effect::NickChanged(_))),
            "not us"
        );

        let ours = run(&mut state, ":Ada!u@h NICK Zara");
        assert_eq!(state.nick, "Zara");
        assert!(ours.contains(&Effect::NickChanged("Zara".into())));
    }

    // ── modes ────────────────────────────────────────────────────────────

    #[test]
    fn a_mode_change_updates_elevation_in_the_roster() {
        let mut state = registered();
        run(&mut state, ":Ada!u@h JOIN #a");
        run(&mut state, ":Bob!u@h JOIN #a");

        let effects = run(&mut state, ":Op!u@h MODE #a +o Bob");
        assert_eq!(state.rosters["#a"]["Bob"], "@");
        assert!(emitted(&effects).iter().any(|u| matches!(
            u,
            ChatUpdate::UserElevation { user, elevation, .. }
                if user == "Bob" && elevation == "@"
        )));
    }

    #[test]
    fn a_user_mode_on_ourselves_is_ignored() {
        // `MODE Ada +i` has no channel and nothing to show.
        let mut state = registered();
        assert!(run(&mut state, ":Ada MODE Ada :+i").is_empty());
    }

    #[test]
    fn a_ban_consumes_its_argument_without_changing_elevation() {
        // `+b` takes an argument but is not a membership prefix. Skipping the
        // argument would misalign every nick after it.
        let mut state = registered();
        run(&mut state, ":Ada!u@h JOIN #a");
        run(&mut state, ":Bob!u@h JOIN #a");

        let effects = run(&mut state, ":Op!u@h MODE #a +bo baddie!*@* Bob");
        assert_eq!(state.rosters["#a"]["Bob"], "@", "the +o still found Bob");
        assert_eq!(emitted(&effects).len(), 1);
    }

    // ── messages ─────────────────────────────────────────────────────────

    #[test]
    fn a_channel_message_becomes_a_message_in_that_channel() {
        let mut state = registered();
        let effects = run(&mut state, ":Bob!u@h PRIVMSG #a :hello");
        assert_eq!(
            effects,
            vec![Effect::Message {
                channel: "#a".into(),
                sender: "Bob".into(),
                content: "hello".into(),
                kind: ChatMessageKind::Message,
                timestamp: None,
                msgid: String::new(),
                reply_to: String::new(),
            }]
        );
    }

    // ── tag messages ─────────────────────────────────────────────────────
    #[test]
    fn a_typing_tag_becomes_a_typing_update() {
        let mut state = registered();
        let effects = run(&mut state, "@+typing=active :Bob!u@h TAGMSG #a");
        assert_eq!(
            effects,
            vec![Effect::Emit(ChatUpdate::Typing {
                channel: "#a".into(),
                nickname: "Bob".into(),
                composing: true,
            })]
        );
    }

    #[test]
    fn paused_and_done_both_take_the_indicator_down() {
        // Only `active` means someone is still composing; the distinction
        // between the other two is not one any reader here acts on.
        for value in ["done", "paused"] {
            let mut state = registered();
            let effects = run(&mut state, &format!("@+typing={value} :Bob!u@h TAGMSG #a"));
            assert_eq!(
                effects,
                vec![Effect::Emit(ChatUpdate::Typing {
                    channel: "#a".into(),
                    nickname: "Bob".into(),
                    composing: false,
                })]
            );
        }
    }

    #[test]
    fn a_typing_tag_sent_to_us_belongs_to_that_conversation() {
        let mut state = registered();
        let effects = run(&mut state, "@+typing=active :Bob!u@h TAGMSG Ada");
        assert_eq!(
            effects,
            vec![Effect::Emit(ChatUpdate::Typing {
                channel: "Bob".into(),
                nickname: "Bob".into(),
                composing: true,
            })]
        );
    }

    #[test]
    fn a_react_tag_becomes_a_reaction_anchored_by_its_reply_tag() {
        let mut state = registered();
        let effects = run(
            &mut state,
            "@+draft/reply=abc123;+draft/react=\u{1f44d} :Bob!u@h TAGMSG #a",
        );
        assert_eq!(
            effects,
            vec![Effect::Emit(ChatUpdate::Reaction {
                channel: "#a".into(),
                msgid: "abc123".into(),
                emoji: "\u{1f44d}".into(),
                sender: "Bob".into(),
            })]
        );
    }

    #[test]
    fn a_reaction_without_a_reply_tag_is_dropped() {
        // Guessing "the newest message" would put the emoji on whatever
        // happened to arrive last, which is worse than showing nothing.
        let mut state = registered();
        assert!(run(&mut state, "@+draft/react=\u{1f44d} :Bob!u@h TAGMSG #a").is_empty());
        assert!(run(
            &mut state,
            "@+draft/reply=abc;+draft/react= :Bob!u@h TAGMSG #a"
        )
        .is_empty());
    }

    #[test]
    fn a_tag_message_we_implement_nothing_for_is_ignored() {
        let mut state = registered();
        assert!(run(&mut state, "@+draft/unknown=1 :Bob!u@h TAGMSG #a").is_empty());
        assert!(run(&mut state, ":Bob!u@h TAGMSG #a").is_empty());
    }

    #[test]
    fn one_tag_message_can_carry_both_a_typing_state_and_a_reaction() {
        let mut state = registered();
        let effects = run(
            &mut state,
            "@+typing=done;+draft/reply=abc;+draft/react=\u{1f525} :Bob!u@h TAGMSG #a",
        );
        assert_eq!(effects.len(), 2);
    }

    #[test]
    fn a_server_message_id_is_carried_onto_the_message() {
        let mut state = registered();
        let effects = run(&mut state, "@msgid=srv-1 :Bob!u@h PRIVMSG #a :hello");
        assert_eq!(
            effects,
            vec![Effect::Message {
                channel: "#a".into(),
                sender: "Bob".into(),
                content: "hello".into(),
                kind: ChatMessageKind::Message,
                timestamp: None,
                msgid: "srv-1".into(),
                reply_to: String::new(),
            }]
        );
    }

    #[test]
    fn message_tags_support_is_published_after_the_capability_ack() {
        let mut state = SessionState::new("Ada".into());
        let effects = run(&mut state, ":srv CAP * ACK :sasl message-tags");
        assert!(effects.contains(&Effect::TagsEnabled(true)));

        let mut without = SessionState::new("Ada".into());
        let effects = run(&mut without, ":srv CAP * ACK :sasl");
        assert!(effects.contains(&Effect::TagsEnabled(false)));
    }

    #[test]
    fn a_private_message_opens_a_conversation_named_after_the_sender() {
        let mut state = registered();
        let effects = run(&mut state, ":Bob!u@h PRIVMSG Ada :psst");
        let Effect::Message { channel, .. } = &effects[0] else {
            panic!("expected a message");
        };
        assert_eq!(channel, "Bob", "not our own nick");
    }

    #[test]
    fn a_ctcp_action_becomes_an_action_line() {
        let mut state = registered();
        let effects = run(&mut state, ":Bob!u@h PRIVMSG #a :\u{1}ACTION waves\u{1}");
        let Effect::Message { content, kind, .. } = &effects[0] else {
            panic!("expected a message");
        };
        assert_eq!(content, "waves");
        assert_eq!(*kind, ChatMessageKind::Action);
    }

    #[test]
    fn a_non_action_ctcp_request_is_not_chat() {
        // VERSION/PING requests would otherwise render as control characters.
        let mut state = registered();
        assert!(run(&mut state, ":Bob!u@h PRIVMSG #a :\u{1}VERSION\u{1}").is_empty());
    }

    #[test]
    fn a_notice_keeps_its_own_kind() {
        let mut state = registered();
        let effects = run(&mut state, ":Bob!u@h NOTICE #a :heads up");
        let Effect::Message { kind, .. } = &effects[0] else {
            panic!("expected a message");
        };
        assert_eq!(*kind, ChatMessageKind::Notice);
    }

    #[test]
    fn server_notices_and_history_replay_are_not_surfaced() {
        let mut state = registered();
        // No `!user@host` in the prefix: a server notice, i.e. MOTD chatter.
        assert!(run(&mut state, ":irc.faforever.com NOTICE * :*** Looking up").is_empty());
        // HistServ replays the backfill; the lines themselves arrive separately.
        assert!(run(&mut state, ":HistServ!u@h PRIVMSG #a :replaying").is_empty());
    }

    #[test]
    fn a_server_time_tag_is_carried_onto_the_message() {
        // Without this every backfilled line would be stamped "now", which is
        // the whole reason `server-time` is negotiated.
        let mut state = registered();
        let effects = run(
            &mut state,
            "@time=2026-01-01T12:00:00.000Z :Bob!u@h PRIVMSG #a :old news",
        );
        let Effect::Message { timestamp, .. } = &effects[0] else {
            panic!("expected a message");
        };
        assert_eq!(timestamp.as_deref(), Some("2026-01-01T12:00:00.000Z"));
    }

    // ── topics ───────────────────────────────────────────────────────────

    #[test]
    fn the_topic_arrives_on_join_and_when_changed() {
        let mut state = registered();
        let on_join = run(&mut state, ":srv 332 Ada #a :Welcome to #a");
        assert_eq!(
            emitted(&on_join),
            vec![&ChatUpdate::Topic {
                channel: "#a".into(),
                topic: "Welcome to #a".into()
            }]
        );

        // RPL_NOTOPIC clears it rather than leaving the old one.
        let none = run(&mut state, ":srv 331 Ada #a :No topic is set");
        assert_eq!(
            emitted(&none),
            vec![&ChatUpdate::Topic {
                channel: "#a".into(),
                topic: String::new()
            }]
        );

        let changed = run(&mut state, ":Bob!u@h TOPIC #a :new topic");
        assert!(emitted(&changed)
            .iter()
            .any(|u| matches!(u, ChatUpdate::Topic { topic, .. } if topic == "new topic")));
        assert!(changed.iter().any(|e| matches!(
            e,
            Effect::Message { content, .. } if content == "changed the topic to: new topic"
        )));
    }

    // ── robustness ───────────────────────────────────────────────────────

    #[test]
    fn malformed_lines_are_ignored_rather_than_panicking() {
        // Every arm destructures params that a hostile or buggy server may
        // omit. None of these should do anything at all.
        let mut state = registered();
        for raw in [
            "JOIN",
            "PART",
            "KICK #a",
            "MODE",
            "MODE #a",
            "NICK",
            "TOPIC #a",
            ":srv 353 Ada",
            ":srv 366 Ada",
            ":srv 332 Ada",
            "PRIVMSG",
            ":Bob!u@h PRIVMSG #a",
            "QUIT",
        ] {
            let Some(line) = irc::parse_line(raw) else {
                continue;
            };
            let effects = handle_line(&line, &mut state, &ctx());
            assert!(
                !effects.iter().any(|e| matches!(e, Effect::Stop(_))),
                "`{raw}` must not end the session"
            );
        }
    }

    #[test]
    fn an_unknown_numeric_is_silently_ignored() {
        let mut state = registered();
        assert!(run(&mut state, ":srv 375 Ada :- MOTD -").is_empty());
    }

    #[test]
    fn a_quit_reports_its_channels_in_a_stable_order() {
        // Rosters live in a `HashMap`, so without an explicit sort the update
        // order would vary run to run.
        let mut state = registered();
        for channel in ["#c", "#a", "#b"] {
            run(&mut state, &format!(":Ada!u@h JOIN {channel}"));
            run(&mut state, &format!(":Bob!u@h JOIN {channel}"));
        }
        let effects = run(&mut state, ":Bob!u@h QUIT :bye");
        let channels: Vec<String> = emitted(&effects)
            .into_iter()
            .filter_map(|u| match u {
                ChatUpdate::UserLeft { channel, .. } => Some(channel.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(channels, vec!["#a", "#b", "#c"]);
    }

    // ── the helpers that moved here with the state machine ───────────────

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn capability_values_are_stripped_from_names() {
        let offered: Vec<String> =
            capability_names("multi-prefix sasl=PLAIN,EXTERNAL draft/chathistory=1000 server-time")
                .collect();
        assert_eq!(
            offered,
            vec!["multi-prefix", "sasl", "draft/chathistory", "server-time"]
        );
    }

    #[test]
    fn bare_capability_names_are_untouched() {
        let offered: Vec<String> = capability_names("sasl server-time").collect();
        assert_eq!(offered, vec!["sasl", "server-time"]);
    }

    #[test]
    fn an_empty_capability_list_yields_nothing() {
        assert_eq!(capability_names("").count(), 0);
    }

    #[test]
    fn pairs_a_single_op_grant_with_its_nick() {
        assert_eq!(
            membership_mode_changes("+o", &args(&["Stormlord"])),
            vec![("Stormlord".to_string(), "+o".to_string())]
        );
    }

    #[test]
    fn pairs_multiple_modes_with_their_nicks_in_order() {
        assert_eq!(
            membership_mode_changes("+oo", &args(&["a", "b"])),
            vec![
                ("a".to_string(), "+o".to_string()),
                ("b".to_string(), "+o".to_string())
            ]
        );
    }

    #[test]
    fn honours_a_sign_change_mid_string() {
        assert_eq!(
            membership_mode_changes("+o-v", &args(&["a", "b"])),
            vec![
                ("a".to_string(), "+o".to_string()),
                ("b".to_string(), "-v".to_string())
            ]
        );
    }

    #[test]
    fn accumulates_repeated_changes_for_one_nick() {
        assert_eq!(
            membership_mode_changes("+ov", &args(&["a", "a"])),
            vec![("a".to_string(), "+o+v".to_string())]
        );
    }
}

#[cfg(test)]
mod reference_chat_tests {
    use super::*;
    fn context() -> SessionContext {
        SessionContext {
            username: "Ada".into(),
            sasl_token: "test".into(),
            wanted_channels: vec!["Bob".into()],
        }
    }
    fn line(state: &mut SessionState, raw: &str) -> Vec<Effect> {
        handle_line(&irc::parse_line(raw).unwrap(), state, &context())
    }
    fn state() -> SessionState {
        let mut state = SessionState::new("Ada".into());
        state.registered = true;
        state.caps.extend(
            [
                "message-tags",
                "echo-message",
                "draft/message-redaction",
                "batch",
                "draft/chathistory",
            ]
            .map(str::to_string),
        );
        state
    }

    #[test]
    fn reference_chat_asks_for_batch_framing() {
        assert!(WANTED_CAPS.contains(&"batch"));
    }

    #[test]
    fn reference_chat_withholds_private_history_without_batch_framing() {
        let mut state = state();
        state.caps.remove("batch");
        assert!(outgoing(Outgoing::PrivateHistory("Bob".into()), &mut state).is_empty());
        // Channels keep asking, as they always have.
        assert_eq!(
            request_history("#aeolus", &mut state),
            vec![Effect::Send("CHATHISTORY LATEST #aeolus * 200".into())]
        );
    }

    #[test]
    fn reference_chat_replayed_part_and_rename_leave_the_live_session_alone() {
        let mut state = state();
        state.rosters.entry("#aeolus".into()).or_default();
        line(&mut state, "BATCH +h1 chathistory #aeolus");
        assert!(line(&mut state, "@batch=h1 :Ada!u@h PART #aeolus").is_empty());
        assert!(line(&mut state, "@batch=h1 :Ada!u@h NICK OldAda").is_empty());
        assert!(line(&mut state, "@batch=h1 :Bob!u@h JOIN #aeolus").is_empty());
        assert_eq!(state.nick, "Ada");
        assert!(state.rosters.contains_key("#aeolus"));
        // A message replayed in the same batch still arrives, as history,
        // once the batch ends.
        assert!(line(
            &mut state,
            "@batch=h1;msgid=m1 :Bob!u@h PRIVMSG #aeolus :hello"
        )
        .is_empty());
        assert!(matches!(
            line(&mut state, "BATCH -h1").as_slice(),
            [Effect::History { channel, lines, .. }] if channel == "#aeolus" && lines.len() == 1
        ));
        // Live again once the batch ends.
        assert!(!line(&mut state, ":Ada!u@h PART #aeolus").is_empty());
    }

    #[test]
    fn reference_chat_a_batch_nested_in_history_is_history_too() {
        let mut state = state();
        line(&mut state, "BATCH +h1 chathistory Bob");
        line(&mut state, "@batch=h1 BATCH +m1 draft/multiline Bob");
        assert!(line(&mut state, "@batch=m1;msgid=m2 :Bob!u@h PRIVMSG Ada :old").is_empty());
        // The inner batch ending releases nothing; the history ending does.
        assert!(line(&mut state, "@batch=h1 BATCH -m1").is_empty());
        assert!(matches!(
            line(&mut state, "BATCH -h1").as_slice(),
            [Effect::History { channel, lines, .. }] if channel == "Bob" && lines[0].content == "old"
        ));
    }

    #[test]
    fn a_history_batch_arrives_whole_once_it_ends() {
        let mut state = state();
        line(&mut state, "BATCH +h1 chathistory #aeolus");
        for (id, text) in [("m1", "first"), ("m2", "second"), ("m3", "third")] {
            let raw = format!(
                "@batch=h1;msgid={id};time=2026-01-01T00:00:0{}Z :Bob!u@h PRIVMSG #aeolus :{text}",
                &id[1..]
            );
            assert!(
                line(&mut state, &raw).is_empty(),
                "held until the batch ends"
            );
        }
        // A reaction replayed with them comes after the messages it is on.
        assert!(line(
            &mut state,
            "@batch=h1;msgid=r1;+draft/react=👍;+draft/reply=m2 :Cid!u@h TAGMSG #aeolus"
        )
        .is_empty());
        // Live traffic meanwhile is not held back.
        assert!(!line(&mut state, ":Dan!u@h PRIVMSG #aeolus :live").is_empty());

        let released = line(&mut state, "BATCH -h1");
        let [Effect::History { channel, lines, .. }, Effect::Emit(ChatUpdate::Reaction { msgid, .. })] =
            released.as_slice()
        else {
            panic!("expected the history, then the reaction: {released:?}");
        };
        assert_eq!(channel, "#aeolus");
        assert_eq!(msgid, "m2");
        assert_eq!(
            lines.iter().map(|l| l.content.as_str()).collect::<Vec<_>>(),
            ["first", "second", "third"]
        );
        assert_eq!(lines[0].timestamp.as_deref(), Some("2026-01-01T00:00:01Z"));
        assert!(state.history_held.is_empty(), "nothing left over");
    }

    #[test]
    fn a_history_batch_holds_no_more_than_its_bound() {
        let mut state = state();
        line(&mut state, "BATCH +h1 chathistory #aeolus");
        for i in 0..MAX_HELD_HISTORY + 5 {
            line(
                &mut state,
                &format!("@batch=h1;msgid=m{i} :Bob!u@h PRIVMSG #aeolus :{i}"),
            );
        }
        let released = line(&mut state, "BATCH -h1");
        let [Effect::History { lines, .. }] = released.as_slice() else {
            panic!("expected one history: {released:?}");
        };
        assert_eq!(lines.len(), MAX_HELD_HISTORY);
        assert_eq!(lines[0].content, "0", "the first lines are the ones kept");
    }

    #[test]
    fn scrolling_up_asks_for_the_hundred_lines_before_the_oldest() {
        let mut state = state();
        assert_eq!(
            outgoing(
                Outgoing::EarlierHistory {
                    channel: "#aeolus".into(),
                    before: "m1".into(),
                },
                &mut state,
            ),
            vec![Effect::Send(
                "CHATHISTORY BEFORE #aeolus msgid=m1 100".into()
            )]
        );
        // Nothing that could split the request line, and nothing without
        // batch framing to tell the answer apart.
        for (channel, before) in [("#aeolus", "m 1"), ("#aeolus", ":m1"), ("", "m1")] {
            let earlier = Outgoing::EarlierHistory {
                channel: channel.into(),
                before: before.into(),
            };
            assert!(
                outgoing(earlier, &mut state).is_empty(),
                "{channel:?} {before:?}"
            );
        }
        state.caps.remove("batch");
        let earlier = Outgoing::EarlierHistory {
            channel: "#aeolus".into(),
            before: "m1".into(),
        };
        assert!(outgoing(earlier, &mut state).is_empty());
    }

    #[test]
    fn an_earlier_answer_is_marked_and_says_whether_there_is_more() {
        let mut state = state();
        let earlier = || Outgoing::EarlierHistory {
            channel: "#aeolus".into(),
            before: "m500".into(),
        };
        outgoing(earlier(), &mut state);
        line(&mut state, "BATCH +e1 chathistory #aeolus");
        for i in 0..EARLIER_HISTORY_LINES {
            line(
                &mut state,
                &format!("@batch=e1;msgid=e{i} :Bob!u@h PRIVMSG #aeolus :{i}"),
            );
        }
        assert!(matches!(
            line(&mut state, "BATCH -e1").as_slice(),
            [Effect::History { earlier: true, more_before: true, lines, .. }]
                if lines.len() == EARLIER_HISTORY_LINES as usize
        ));

        // A short answer means the server has nothing before it.
        outgoing(earlier(), &mut state);
        line(&mut state, "BATCH +e2 chathistory #aeolus");
        line(
            &mut state,
            "@batch=e2;msgid=x :Bob!u@h PRIVMSG #aeolus :first ever",
        );
        assert!(matches!(
            line(&mut state, "BATCH -e2").as_slice(),
            [Effect::History {
                earlier: true,
                more_before: false,
                ..
            }]
        ));
    }

    #[test]
    fn an_empty_answer_still_reaches_the_conversation_that_asked() {
        let mut state = state();
        outgoing(
            Outgoing::EarlierHistory {
                channel: "Bob".into(),
                before: "m1".into(),
            },
            &mut state,
        );
        // The server spells the target its own way.
        line(&mut state, "BATCH +e1 chathistory bob");
        assert_eq!(
            line(&mut state, "BATCH -e1"),
            vec![Effect::History {
                channel: "Bob".into(),
                lines: Vec::new(),
                earlier: true,
                more_before: false,
            }]
        );
    }

    #[test]
    fn opening_a_channel_is_not_earlier_history() {
        let mut state = state();
        request_history("#aeolus", &mut state);
        line(&mut state, "BATCH +h1 chathistory #aeolus");
        line(
            &mut state,
            "@batch=h1;msgid=m1 :Bob!u@h PRIVMSG #aeolus :hi",
        );
        assert!(matches!(
            line(&mut state, "BATCH -h1").as_slice(),
            [Effect::History {
                earlier: false,
                more_before: false,
                ..
            }]
        ));
    }

    #[test]
    fn private_conversations_ask_for_more_history_than_channels() {
        let mut state = state();
        assert_eq!(
            request_history("Bob", &mut state),
            vec![Effect::Send("CHATHISTORY LATEST Bob * 500".into())]
        );
        assert_eq!(
            request_history("#aeolus", &mut state),
            vec![Effect::Send("CHATHISTORY LATEST #aeolus * 200".into())]
        );
    }
    #[test]
    fn reference_chat_retracts_java_reactions_by_their_server_event_id() {
        let mut state = state();
        line(
            &mut state,
            "@msgid=reaction-1;+draft/reply=message-1;+draft/react=:+1: :Ada!u@h TAGMSG Bob",
        );
        assert_eq!(
            outgoing(
                Outgoing::Unreact {
                    channel: "Bob".into(),
                    msgid: "message-1".into(),
                    emoji: ":+1:".into()
                },
                &mut state
            ),
            vec![Effect::Send("REDACT Bob reaction-1".into())]
        );
        assert_eq!(
            line(&mut state, ":Ada!u@h REDACT Bob reaction-1"),
            vec![Effect::Emit(ChatUpdate::ReactionRemoved {
                channel: "Bob".into(),
                msgid: "message-1".into(),
                emoji: ":+1:".into(),
                sender: "Ada".into()
            })]
        );
        assert!(line(
            &mut state,
            "@msgid=reaction-1;+draft/reply=message-1;+draft/react=:+1: :Ada!u@h TAGMSG Bob"
        )
        .is_empty());
    }
    #[test]
    fn reference_chat_never_retracts_another_users_reaction() {
        let mut state = state();
        line(
            &mut state,
            "@msgid=r1;+draft/reply=m1;+draft/react=:thinking: :Bob!u@h TAGMSG #a",
        );
        assert!(outgoing(
            Outgoing::Unreact {
                channel: "#a".into(),
                msgid: "m1".into(),
                emoji: ":thinking:".into()
            },
            &mut state
        )
        .is_empty());
    }
    #[test]
    fn reference_chat_delivers_server_deletions_and_drops_late_history_copies() {
        let mut state = state();
        assert_eq!(
            line(&mut state, ":Op!u@h REDACT #a m1"),
            vec![Effect::Emit(ChatUpdate::MessageRedacted {
                channel: "#a".into(),
                msgid: "m1".into()
            })]
        );
        assert!(line(&mut state, "@msgid=m1 :Bob!u@h PRIVMSG #a :removed text").is_empty());
    }
    #[test]
    fn reference_chat_ignores_echoed_and_replayed_typing_notices() {
        let mut state = state();
        assert!(line(&mut state, "@+typing=active :Ada!u@h TAGMSG #a").is_empty());
        line(&mut state, "BATCH +h1 chathistory #a");
        assert!(line(&mut state, "@batch=h1;+typing=active :Bob!u@h TAGMSG #a").is_empty());
        line(&mut state, "BATCH -h1");
        assert_eq!(
            line(&mut state, "@+typing=active :Bob!u@h TAGMSG #a"),
            vec![Effect::Emit(ChatUpdate::Typing {
                channel: "#a".into(),
                nickname: "Bob".into(),
                composing: true,
            })]
        );
    }

    #[test]
    fn reference_chat_private_history_is_capability_gated_and_deduplicated() {
        let mut state = state();
        let request = || Outgoing::PrivateHistory("Bob".into());
        assert_eq!(
            outgoing(request(), &mut state),
            vec![Effect::Send("CHATHISTORY LATEST Bob * 500".into())]
        );
        assert!(outgoing(Outgoing::PrivateHistory("bob".into()), &mut state).is_empty());
        assert!(outgoing(Outgoing::ClosePrivate("Bob".into()), &mut state).is_empty());
        assert_eq!(
            outgoing(request(), &mut state),
            vec![Effect::Send("CHATHISTORY LATEST Bob * 500".into())]
        );
        let mut other = SessionState::new("Ada".into());
        other.registered = true;
        assert!(outgoing(request(), &mut other).is_empty());
        other.caps.insert("draft/chathistory".into());
        // History without batch framing would arrive looking live.
        assert!(outgoing(request(), &mut other).is_empty());
        other.caps.insert("batch".into());
        assert_eq!(
            outgoing(request(), &mut other),
            vec![Effect::Send("CHATHISTORY LATEST Bob * 500".into())]
        );
        for departure in [":Ada!u@h PART #MixedCase", ":Op!u@h KICK #MixedCase Ada"] {
            line(&mut state, ":Ada!u@h JOIN #MixedCase");
            line(&mut state, departure);
            assert!(line(&mut state, ":Ada!u@h JOIN #MixedCase")
                .contains(&Effect::Send("CHATHISTORY LATEST #MixedCase * 200".into())));
        }
    }
    #[test]
    fn reference_chat_reconnect_requests_private_history_without_joining_a_nickname() {
        let mut state = state();
        let effects = line(&mut state, ":srv 001 Ada :Welcome");
        assert!(effects.contains(&Effect::Send("CHATHISTORY LATEST Bob * 500".into())));
        assert!(!effects.contains(&Effect::Send("JOIN Bob".into())));
    }
    #[test]
    fn reference_chat_backfill_is_quiet_and_own_private_echo_uses_the_recipient() {
        let mut state = state();
        line(&mut state, ":srv BATCH +old chathistory Bob");
        assert!(line(
            &mut state,
            "@batch=old;msgid=m1 :Bob!u@h PRIVMSG Ada :earlier"
        )
        .is_empty());
        assert!(
            matches!(&line(&mut state, ":srv BATCH -old")[0], Effect::History { channel, .. } if channel == "Bob")
        );
        assert!(
            matches!(&line(&mut state, "@msgid=m2 :Ada!u@h PRIVMSG Bob :new")[0], Effect::Message { channel, .. } if channel == "Bob")
        );
    }
}
