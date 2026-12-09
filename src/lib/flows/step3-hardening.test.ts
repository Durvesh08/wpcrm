import { describe, expect, it } from "vitest";
import { validateCollectedInput, isAutoAdvancing } from "./engine";
import { validateFlowForActivation } from "./validate";

describe("Flows Step 3 hardening", () => {
  it("validates collect_input email, phone, and regex constraints at runtime", () => {
    expect(validateCollectedInput("ada@example.com", "email")).toBe(true);
    expect(validateCollectedInput("not-an-email", "email")).toBe(false);

    expect(validateCollectedInput("+1 415-555-0199", "phone")).toBe(true);
    expect(validateCollectedInput("abc123", "phone")).toBe(false);

    expect(validateCollectedInput("ORD-402", "regex", "^ORD-\\d+$")).toBe(true);
    expect(validateCollectedInput("INVALID", "regex", "^ORD-\\d+$")).toBe(false);

    expect(validateCollectedInput("   ", "any")).toBe(false);
    expect(validateCollectedInput("hello", "any")).toBe(true);
  });

  it("classifies http_fetch as auto-advancing", () => {
    expect(isAutoAdvancing("http_fetch")).toBe(true);
  });

  it("detects pure auto-advance infinite loops while allowing button menu loops", () => {
    const infiniteLoopIssues = validateFlowForActivation(
      {
        name: "Test Flow",
        trigger_type: "first_inbound_message",
        trigger_config: {},
        entry_node_id: "start",
      },
      [
        { node_key: "start", node_type: "start", config: { next_node_key: "msg_a" } },
        {
          node_key: "msg_a",
          node_type: "send_message",
          config: { text: "loop", next_node_key: "msg_b" },
        },
        {
          node_key: "msg_b",
          node_type: "send_message",
          config: { text: "loop back", next_node_key: "msg_a" },
        },
      ],
    );
    expect(infiniteLoopIssues.some((i) => i.message.includes("Infinite auto-advance loop"))).toBe(true);

    const interactiveMenuIssues = validateFlowForActivation(
      {
        name: "Test Flow",
        trigger_type: "first_inbound_message",
        trigger_config: {},
        entry_node_id: "start",
      },
      [
        { node_key: "start", node_type: "start", config: { next_node_key: "menu" } },
        {
          node_key: "menu",
          node_type: "send_buttons",
          config: {
            text: "Choose an option",
            buttons: [
              { reply_id: "repeat", title: "Menu", next_node_key: "menu" },
              { reply_id: "bye", title: "Done", next_node_key: "done" },
            ],
          },
        },
        { node_key: "done", node_type: "end", config: {} },
      ],
    );
    expect(interactiveMenuIssues).toEqual([]);
  });
});
