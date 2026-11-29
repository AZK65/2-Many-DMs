export type ConnectorResyncStatus = {
  accountId: string;
  phase: "running" | "ready" | "attention" | "error";
  busy: boolean;
  startedAt: number;
  message: string;
};
