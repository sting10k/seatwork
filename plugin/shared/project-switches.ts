/** The words a project's own settings give for the room's four switches, and `room` to follow the room's value again. */

export const TIMELINE_MODES = ["off", "shadow", "on"] as const;
export type TimelineMode = (typeof TIMELINE_MODES)[number];
export const ON_OFF = ["on", "off"] as const;
export type OnOff = (typeof ON_OFF)[number];
export const ROOM_VALUE = "room";

/** The four switches as a project's own settings give them, flat; a key absent where it follows the room. */
export interface ProjectSwitches {
  timeline?: TimelineMode;
  acceptance?: OnOff;
  knowledge?: OnOff;
  decisions?: OnOff;
}

/** The four switches as the room's policy gives them, each as its district reads it. */
export interface RoomSwitches {
  timeline: TimelineMode;
  acceptance: OnOff;
  knowledge: OnOff;
  decisions: OnOff;
}

/** The words given for a project's own switches: each a value of the room's key, or `room` for the room's again; a key absent leaves that switch as it is. */
export interface SwitchChoices {
  timeline?: TimelineMode | typeof ROOM_VALUE;
  acceptance?: OnOff | typeof ROOM_VALUE;
  knowledge?: OnOff | typeof ROOM_VALUE;
  decisions?: OnOff | typeof ROOM_VALUE;
}
