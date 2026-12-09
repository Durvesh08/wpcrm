import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  logUpdates: [] as unknown[],
  deliverable: true,
}));

vi.mock("@/lib/webhooks/ssrf", () => ({
  isDeliverableUrl: vi.fn(async () => h.deliverable),
}));

vi.mock("@/lib/routing/assign", () => ({
  assignConversation: vi.fn(async () => {}),
}));

vi.mock("./meta-send", () => ({
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
  engineSendTemplate: vi.fn(async () => ({ whatsapp_message_id: "m1" })),
}));

vi.mock("./admin-client", () => ({
  supabaseAdmin: () => ({
    rpc: async () => ({ error: null }),
    from(table: string) {
      const state: { op: string } = { op: "select" };
      const b: Record<string, unknown> = {
        select: () => b,
        insert: () => ((state.op = "insert"), b),
        update: (p: unknown) => {
          state.op = "update";
          if (table === "automation_logs") h.logUpdates.push(p);
          return b;
        },
        eq: () => b,
        gte: () => b,
        is: () => b,
        order: () => b,
        limit: () => b,
        single: async () => {
          if (table === "automation_logs") {
            return { data: { id: "log-1", steps_executed: [], status: "success" }, error: null };
          }
          return { data: { id: "a1", account_id: "acct-1", is_active: false }, error: null };
        },
        maybeSingle: async () => {
          if (table === "contacts") return { data: { id: "c1" }, error: null };
          return { data: null, error: null };
        },
        then: (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) => {
          if (table === "automations") {
            return Promise.resolve({
              data: [
                {
                  id: "a1",
                  account_id: "acct-1",
                  user_id: "u1",
                  trigger_type: "new_message_received",
                  trigger_config: {},
                  is_active: true,
                },
              ],
              error: null,
            }).then(onF, onR);
          }
          if (table === "automation_steps") {
            return Promise.resolve({
              data: [
                {
                  id: "s-hook",
                  automation_id: "a1",
                  parent_step_id: null,
                  step_type: "send_webhook",
                  position: 0,
                  step_config: { url: "http://127.0.0.1/internal" },
                },
              ],
              error: null,
            }).then(onF, onR);
          }
          return Promise.resolve({ data: null, error: null }).then(onF, onR);
        },
      };
      return b;
    },
  }),
}));

import { runAutomationsForTrigger } from "./engine";

describe("Automations Step 3 hardening", () => {
  beforeEach(() => {
    h.logUpdates = [];
    h.deliverable = false;
  });

  it("blocks send_webhook to private/non-deliverable SSRF URLs", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await runAutomationsForTrigger({
      accountId: "acct-1",
      triggerType: "new_message_received",
      contactId: "c1",
      context: { message_text: "hello" },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    const failedUpdate = h.logUpdates.find(
      (u) => (u as { status?: string }).status === "failed",
    ) as { error_message?: string } | undefined;
    expect(failedUpdate?.error_message).toMatch(/SSRF blocked/i);
    vi.unstubAllGlobals();
  });
});
