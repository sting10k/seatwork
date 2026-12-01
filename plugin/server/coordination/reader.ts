import config from "../../shared/mail.json";
import { MailError } from "./address";
import type { MailEngine } from "./engine";
import { clock, digest, envelope, line } from "./envelope";
import type { Hit, Message } from "./store";
import { answeredWith, offered, verdictOf } from "../signals";

/** A seat's mailbox as it asks to see it: what waits, one mail, a thread, sent, owed, a search. */

/** What a seat may ask of its mailbox; each field is optional and read as text or a number. */
interface InboxArgs {
  view?: unknown;
  id?: unknown;
  thread?: unknown;
  q?: unknown;
  signal?: unknown;
  since?: unknown;
  limit?: unknown;
  bodies?: unknown;
  peek?: unknown;
  project?: unknown;
}

export const VIEWS = ["new", "all", "sent", "owed", "thread", "search"] as const;
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const LIMIT_MOST = config.inbox.limitMost;
const limitOf = (value: unknown, fallback: number) =>
  Math.min(Math.max(1, Math.trunc(Number(value)) || fallback), LIMIT_MOST);
const minutesSince = (at: string, now: number) => Math.max(0, Math.round((now - Date.parse(at)) / 60_000));

/** The asks a seat has not answered, as one line under what it reads, with what answers each; empty when it owes none. */
function owedLine(engine: MailEngine, me: string, now: number): string {
  const owed = engine.storeOf(me, false)?.owedBy(me) ?? [];
  if (owed.length === 0) return "";
  const shown = owed.slice(0, 5);
  const list = shown.map(
    (ask) => `#${ask.id} (${[ask.signal, `${minutesSince(ask.at, now)} min`].filter(Boolean).join(", ")})`,
  );
  return `[room] you owe ${owed.length === 1 ? "an answer" : `${owed.length} answers`}: ${list.join(", ")}${owed.length > 5 ? ", …" : ""}. ${answers(engine, me, shown)}`;
}

/** What answers the asks a seat owes: a tool for an ask no mail answers; else a mail with reply_to, and for a hand-in of a seat it judges, its verdict. */
function answers(engine: MailEngine, me: string, owed: readonly Message[]): string {
  const role = engine.seat(me)?.role;
  const byTool = owed.flatMap((ask) => {
    const tool = answeredWith(ask.signal);
    return tool ? [`#${ask.id} with ${tool}, never by mail`] : [];
  });
  const byMail = owed.filter((ask) => !answeredWith(ask.signal));
  const verdicts = [
    ...new Set(byMail.flatMap((ask) => offered(role, ask.senderRole, "down").filter((word) => verdictOf(word)))),
  ];
  const mail =
    byMail.length === 0
      ? null
      : verdicts.length > 0
        ? `Answer with reply_to: a hand-in by your ${verdicts.join(" or ")} once you have judged it, not a mail while you check; a question or a challenge by a mail.`
        : "Answer with reply_to.";
  return [mail, byTool.length > 0 ? `Answer ${byTool.join("; ")}.` : null].filter(Boolean).join(" ");
}

/** What a thread view says of the older mails of the thread its `limit` left out, and how the seat reads them. */
const olderLine = (older: number, limit: number) =>
  [
    `${older} older mail${older === 1 ? " of this thread is" : "s of this thread are"} not shown:`,
    ...(limit < LIMIT_MOST ? [`ask with a larger \`limit\`, ${LIMIT_MOST} at most, or`] : []),
    `find ${older === 1 ? "it" : "them"} with \`q\` and \`thread\`, and read one whole by \`id\``,
  ].join(" ");

/** One search hit as a line: id, time, sender, subject, the words around the match. */
const hitLine = (hit: Hit, from: string) => `#${hit.id} ${clock(hit.at)} ${from} · ${hit.subject} · ${hit.snippet}`;

/** A seat's mailbox as the view it asks for: one mail by id, or what is new, all, sent, owed, a thread or a search; a report held for its round is read in none until it goes. */
export function inbox(engine: MailEngine, me: string, args: InboxArgs, now: number): string {
  const store = engine.storeOf(me, false);
  const limit = limitOf(args.limit, config.inbox.limit);
  const at = new Date(now).toISOString();
  const id = Number(String(args.id ?? "").replace(/^#/, "")) || 0;
  if (id) {
    const message = store?.get(id);
    const seenBy = engine.seenBy(me);
    if (!store || !message || (seenBy && !store.seen(id, seenBy)))
      throw new MailError("UNKNOWN_MAIL", `no mail #${id} that you may read is in your project`, undefined, {
        tool: "seatwork_inbox",
        args: { view: "all" },
      });
    const held = store
      .deliveries(id)
      .some((to) => to.seat === me && to.state === "queued" && to.heldUntil !== null && to.heldUntil > at);
    if (held) return `mail #${id} is held until the rest of its round reports`;
    return envelope({ message, from: engine.label(message.sender, me) });
  }
  const view = text(args.view) ?? (text(args.thread) ? "thread" : text(args.q) ? "search" : "new");
  if (!(VIEWS as readonly string[]).includes(view))
    throw new MailError("INVALID_ARGUMENT", `\`view\` is one of ${VIEWS.join(", ")}; or give \`id\``);
  const from = (sender: string) => engine.label(sender, me);
  const none = (what: string) => [what, owedLine(engine, me, now)].filter(Boolean).join("\n");
  const project = text(args.project);
  if (project) return acrossProjects(engine, me, project, view, args, limit, at);
  if (view === "new") {
    const mails = engine.takeHeld(me, args.peek === true);
    if (mails.length === 0) return none("inbox empty");
    return [digest(mails.map((mail) => engine.shown(mail, me, true))), owedLine(engine, me, now)]
      .filter(Boolean)
      .join("\n\n");
  }
  if (!store) return none("no mail yet");
  if (view === "all") {
    const mails = store.received(me, limit, at, { since: text(args.since), signal: text(args.signal) });
    return mails.map((mail) => line(mail, from(mail.sender), mail.state)).join("\n") || "no mail yet";
  }
  if (view === "sent") {
    const sent = store.sent(me, limit, text(args.since));
    return (
      sent
        .map((message) =>
          line(
            message,
            `to ${store
              .deliveries(message.id)
              .map((to) => `${engine.label(to.seat, me)} [${to.state}]`)
              .join(", ")}`,
          ),
        )
        .join("\n") || "you sent no mail yet"
    );
  }
  if (view === "owed") {
    const mine = store.owedBy(me).map((ask) => `you owe: ${line(ask, from(ask.sender))}`);
    const theirs = store.owedTo(me).map((ask) => `you wait for: ${line(ask, "you")}`);
    return [...mine, ...theirs].join("\n") || "nothing is owed";
  }
  if (view === "thread") {
    const thread = text(args.thread);
    if (!thread) throw new MailError("INVALID_ARGUMENT", "give `thread`: the thread a mail names");
    const seenBy = engine.seenBy(me);
    const mails = store.thread(thread, seenBy, limit, me, at);
    if (mails.length === 0) return `no mail in thread ${thread} that you may read`;
    const older = store.threadCount(thread, seenBy, me, at) - mails.length;
    const body =
      args.bodies === true
        ? mails.map((message) => envelope({ message, from: from(message.sender) })).join("\n\n")
        : mails.map((message) => line(message, from(message.sender))).join("\n");
    return older > 0 ? `${body}\n${olderLine(older, limit)}` : body;
  }
  const q = text(args.q);
  if (!q) throw new MailError("INVALID_ARGUMENT", "give `q`: the words to look for");
  const hits = store.search(
    q,
    engine.seenBy(me),
    { limit, thread: text(args.thread), signal: text(args.signal), since: text(args.since) },
    me,
    at,
  );
  return hits.map((hit) => hitLine(hit, from(hit.sender))).join("\n") || `nothing matches \`${q}\``;
}

/** Search or thread in another project's store, or all, for a seat that reads every project. */
function acrossProjects(
  engine: MailEngine,
  me: string,
  project: string,
  view: string,
  args: InboxArgs,
  limit: number,
  at: string,
): string {
  if (engine.seenBy(me) !== null)
    throw new MailError("INVALID_ARGUMENT", "`project` is for a seat that reads every project; yours reads its own");
  if (view !== "search" && view !== "thread")
    throw new MailError("INVALID_ARGUMENT", "`project` goes with view search or thread");
  if (view === "search" && !text(args.q)) throw new MailError("INVALID_ARGUMENT", "give `q`: the words to look for");
  if (view === "thread" && !text(args.thread))
    throw new MailError("INVALID_ARGUMENT", "give `thread`: the thread a mail names");
  const stores = engine.storesAt(project);
  if (stores.length === 0)
    throw new MailError("INVALID_ARGUMENT", `no project of the room is ${project}; give its folder, its name or all`);
  const from = (sender: string) => engine.label(sender, me);
  const out: string[] = [];
  for (const { folder, store, error } of stores) {
    if (error) out.push(`[${folder}] could not be read: ${error}`);
    if (!store) continue;
    const found =
      view === "thread"
        ? store
            .thread(text(args.thread) ?? "", null, limit, me, at)
            .map((message) => line(message, from(message.sender)))
        : store
            .search(text(args.q) ?? "", null, { limit, signal: text(args.signal), since: text(args.since) }, me, at)
            .map((hit) => hitLine(hit, from(hit.sender)));
    if (found.length > 0) out.push(`[${folder}]`, ...found);
  }
  return out.join("\n") || "nothing found";
}
