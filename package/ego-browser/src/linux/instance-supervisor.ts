// Minimal per-profile-instance policy. Unlike supervisor.ts it never exits
// the host: a profile instance that exceeds its budget is marked down.

import { RestartPolicy, type RestartDecision } from "./supervisor.js";

export class InstanceSupervisor {
  readonly policy: RestartPolicy;
  state: "up" | "down" = "up";

  constructor(options: { maxRestarts?: number } = {}) {
    this.policy = new RestartPolicy(
      options.maxRestarts ? { maxRestarts: options.maxRestarts } : {},
    );
  }

  noteCrash(): RestartDecision {
    const decision = this.policy.noteRestart();
    if ("reason" in decision) this.state = "down";
    return decision;
  }

  markUp(): void {
    this.state = "up";
  }

  markDown(): void {
    this.state = "down";
  }
}
