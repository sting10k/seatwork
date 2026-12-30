import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import bounds from "./knowledge.json";
import work from "./work.json";

/** What the open app asks the room: what waits on the Owner, the room's seats, its decisions and follow-ups, and the seats of each project. */

export const roomWaiting = defineRpc({
  name: "room.waiting",
  input: z.object({}),
  output: z.object({
    waiting: z.array(
      z.object({
        key: z.string(),
        agentId: z.string(),
        title: z.string().nullable(),
        what: z.string(),
        quotaResetsAt: z.number().optional(),
        at: z.string(),
      }),
    ),
    seats: z.array(z.string()),
  }),
});

/** A decision as the app shows it. whose: whose word it is, by the words of knowledge.json's `decide`. toldTo: the label of the role that recorded it, null where the room no longer holds the seat. withdrawn: how one that was withdrawn ended, null for one in force or replaced: `by` the seat as a sentence names it, null where a person struck it (byPerson) or the room no longer holds the seat; reason null for none. */
const decision = z.object({
  id: z.number(),
  scope: z.enum(["room", "project"]),
  topic: z.string(),
  statement: z.string(),
  detail: z.string(),
  detailSize: z.number(),
  whose: z.string(),
  version: z.number(),
  since: z.string(),
  toldTo: z.string().nullable(),
  state: z.string(),
  withdrawn: z
    .object({ at: z.string(), by: z.string().nullable(), byPerson: z.boolean(), reason: z.string().nullable() })
    .nullable(),
});

export const roomDecisions = defineRpc({
  name: "room.decisions",
  input: z.object({ folder: z.string().max(4096), earlier: z.boolean().default(false) }),
  output: z.object({
    project: z.string().nullable(),
    off: z.boolean(),
    offBy: z.string().nullable(),
    inForce: z.array(decision),
    earlier: z.number(),
    closed: z.array(decision),
  }),
});

/** A person's message as the tab shows it: whole, or its first line, with its size. */
const message = z.object({ text: z.string(), chars: z.number(), whole: z.boolean() });

/** The person's messages a decision the tab of a folder shows names (`named`), each with when its turn began or why it cannot be shown; or, of one that names none, those in the turn that recorded it: when that turn began, each message whole or, past the bound of `read`, its size and first line, and how many more follow; or why there are none, by the reasons the record gives. */
export const roomDecisionMessages = defineRpc({
  name: "room.decision-messages",
  input: z.object({ folder: z.string().max(4096), id: z.number().int() }),
  output: z.union([
    z.object({
      named: z.array(
        z.union([message.extend({ began: z.string() }), z.object({ none: z.enum(["off", "gone", "closed"]) })]),
      ),
    }),
    z.object({
      began: z.string(),
      messages: z.array(message),
      more: z.number(),
    }),
    z.object({ none: z.enum(["open", "off", "gone", "closed", "silent", "unread"]) }),
  ]),
});

/** The person strikes a decision in force that the tab of a folder shows, with a reason or none. */
export const roomDecisionStrike = defineRpc({
  name: "room.decision-strike",
  input: z.object({
    folder: z.string().max(4096),
    id: z.number().int(),
    reason: z.string().trim().max(bounds.decide.statementChars).default(""),
  }),
  output: z.object({}),
});

/** A follow-up as the app shows it. from, closedBy: the seat as a sentence names it, null where the room no longer holds it, closedBy null too where a person closed it (byPerson). at, closedAt: ISO times. reason: null for a close a person gave none for. */
const followup = z.object({
  id: z.string(),
  title: z.string(),
  text: z.string(),
  kind: z.string(),
  from: z.string().nullable(),
  at: z.string(),
  closedAt: z.string().nullable(),
  closedBy: z.string().nullable(),
  byPerson: z.boolean(),
  reason: z.string().nullable(),
});

/** The follow-ups of a folder's project: the open ones oldest first, at most a list's length, with how many are open and closed; the closed ones newest closed first when asked. */
export const roomFollowups = defineRpc({
  name: "room.followups",
  input: z.object({ folder: z.string().max(4096), closed: z.boolean().default(false) }),
  output: z.object({
    project: z.string().nullable(),
    open: z.array(followup),
    openTotal: z.number(),
    closedTotal: z.number(),
    closed: z.array(followup),
  }),
});

/** The follow-up an id names, open or closed: of a folder's project, or, with no folder or one in no project, of each project that holds that id. project: the one looked in, null for all. folder: the project's own, by which a found one is closed. */
export const roomFollowup = defineRpc({
  name: "room.followup",
  input: z.object({ id: z.string().max(200), folder: z.string().max(4096).optional() }),
  output: z.object({
    project: z.string().nullable(),
    found: z.array(z.object({ project: z.string(), folder: z.string(), followup })),
  }),
});

/** A person closes a follow-up of a folder's project, with a reason or none. */
export const roomFollowupClose = defineRpc({
  name: "room.followup-close",
  input: z.object({
    folder: z.string().max(4096),
    id: z.string().max(200),
    reason: z.string().trim().max(work.textChars).default(""),
  }),
  output: z.object({ followup }),
});

export const roomStatus = defineRpc({
  name: "room.status",
  input: z.object({}),
  output: z.object({
    waiting: z.array(
      z.object({
        key: z.string(),
        agentId: z.string(),
        title: z.string().nullable(),
        what: z.string(),
        quotaResetsAt: z.number().optional(),
        at: z.string(),
        project: z.string(),
      }),
    ),
    projects: z.array(
      z.object({
        name: z.string(),
        seats: z.array(
          z.object({
            agentId: z.string(),
            role: z.string(),
            title: z.string().nullable(),
            status: z.string(),
            held: z.number(),
            depth: z.number(),
          }),
        ),
      }),
    ),
  }),
});

export const SHOWN = ["waiting", "status", "decisions", "followups"] as const;

/** What of the room an open screen shows and is told of when it changes: what waits on the Owner and the room's seats, the seats' states, a project's decisions, its follow-ups. */
export type Shown = (typeof SHOWN)[number];

/** A screen follows the room: it names what it shows, and a workspace's panel its folder; it is told, at once and then at each change, which of those changed, and reads them again. */
export const roomChanges = defineSubscription({
  name: "room.changes",
  input: z.object({ shows: z.array(z.enum(SHOWN)).min(1).max(SHOWN.length), folder: z.string().max(4096).optional() }),
  event: z.object({ changed: z.array(z.enum(SHOWN)) }),
});

export const roomClean = defineRpc({
  name: "room.clean",
  input: z.object({}),
  output: z.object({ lines: z.array(z.string()), running: z.boolean() }),
});
