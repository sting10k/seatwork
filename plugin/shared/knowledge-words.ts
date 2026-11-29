import knowledge from "./knowledge.json";

/** The words and bounds of seatwork_knowledge and seatwork_decisions as prompts and their texts name them: `{{decide_statement_chars}}` for decide's statementChars, `{{decide_purpose_topic}}` for its purposeTopic. */
export const KNOWLEDGE_VARS: Record<string, string> = Object.fromEntries(
  Object.entries(knowledge as Record<string, unknown>).flatMap(([section, values]) =>
    typeof values === "object" && values !== null
      ? Object.entries(values).map(([key, value]) => [
          `${section}_${key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`,
          String(value),
        ])
      : [],
  ),
);
