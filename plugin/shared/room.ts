import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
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

const decision = z.object({
  id: z.number(),
  scope: z.enum(["room", "project"]),
  topic: z.string(),
  statement: z.string(),
  detail: z.string(),
  detailSize: z.number(),
  version: z.number(),
  since: z.string(),
  toldTo: z.string().nullable(),
  state: z.string(),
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
