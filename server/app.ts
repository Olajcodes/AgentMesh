import { randomBytes } from "node:crypto";
import express, { type Request, type Response } from "express";
import { nanoid } from "nanoid";
import type { Agent } from "@/lib/types";
import type {
  CoordinationEvent,
  ExecutionResult,
  Task,
  TaskCreateInput,
} from "@/lib/types";
import { TaskCreateInputSchema } from "@/lib/types";
import type { SettlementResult, SettlementRequest } from "@/lib/stellar/client";

type TaskRecord = {
  task: Task;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
  ownerSessionId: string;
};

type PipelineProviders = {
  discoverAgents: () => Promise<Agent[]>;
  analyzeToken: (input: {
    task_id: string;
    prompt: string;
    category: Task["category"];
  }) => Promise<unknown>;
  scoreRisk: (input: {
    task_id: string;
    findings: Record<string, unknown>;
    threshold: number;
  }) => Promise<unknown>;
};

export type AppAdapters = {
  providers: PipelineProviders;
  settle: (input: SettlementRequest) => Promise<SettlementResult>;
};

type AppOptions = {
  providers: PipelineProviders;
  settle: AppAdapters["settle"];
  requireProviderCredentials?: boolean;
  sessionTtlMs?: number;
  sessionCookieSecure?: boolean;
  webOrigin?: string;
  pingIntervalMs?: number;
  now?: () => Date;
};

type BrowserSession = { expiresAt: number };

const SESSION_COOKIE = "agentmesh_session";
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ORCHESTRATOR = "orchestrator";
const EXECUTOR = "execution-node";

export function createApp(options: AppOptions) {
  const app = express();
  const store = new Map<string, TaskRecord>();
  const sessions = new Map<string, BrowserSession>();
  const sseClients = new Map<string, Set<(data: string) => void>>();
  const now = options.now ?? (() => new Date());
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const cookieSecure = options.sessionCookieSecure ?? process.env.NODE_ENV === "production";
  const webOrigin = options.webOrigin ?? process.env.WEB_ORIGIN ?? "http://localhost:3000";

  app.use(express.json());
  app.use((req, res, next) => {
    const origin = req.header("origin");
    if (origin && origin === webOrigin) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header("Access-Control-Allow-Credentials", "true");
      res.header("Vary", "Origin");
      res.header("Access-Control-Allow-Headers", "Content-Type");
      res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (origin && req.method === "POST" && origin !== webOrigin) {
      return res.status(403).json({ error: "origin_not_allowed" });
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });

  function cookieValue(req: Request): string | undefined {
    const pair = req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
    const value = pair?.slice(SESSION_COOKIE.length + 1);
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
  }

  function validSession(req: Request): string | undefined {
    const id = cookieValue(req);
    if (!id) return undefined;
    const session = sessions.get(id);
    if (!session || session.expiresAt <= now().getTime()) {
      sessions.delete(id);
      return undefined;
    }
    return id;
  }

  function setSessionCookie(res: Response, id: string): void {
    const secure = cookieSecure ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(sessionTtlMs / 1000)}${secure}`
    );
  }

  function clearSessionCookie(res: Response): void {
    const secure = cookieSecure ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
    );
  }

  function ownedRecord(req: Request, taskId: string): TaskRecord | undefined {
    const sessionId = validSession(req);
    const record = store.get(taskId);
    return sessionId && record?.ownerSessionId === sessionId ? record : undefined;
  }

  function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
    const full: CoordinationEvent = {
      ...event,
      id: nanoid(),
      timestamp: now().toISOString(),
    };
    const record = store.get(full.taskId);
    if (record) {
      record.events.push(full);
      record.task.updatedAt = full.timestamp;
      updateStatus(record.task, full);
      if (full.type === "execution.confirmed" && full.data) {
        const data = full.data;
        record.execution = {
          taskId: full.taskId,
          operationId: String(data.operationId ?? ""),
          txHash: data.txHash as string | undefined,
          ledger: data.ledger as number | undefined,
          feeCharged: data.feeCharged as string | undefined,
          status: "succeeded",
          logs: (data.logs as string[]) ?? [],
          chain: "stellar-testnet",
          startedAt: full.timestamp,
          completedAt: full.timestamp,
        };
      }
    }
    sseClients.get(full.taskId)?.forEach((send) => send(JSON.stringify(full)));
  }

  app.get("/health", (_req, res) =>
    res.json({ ok: true, network: "stellar-testnet", event: "Stellar Meridian 2026" })
  );

  app.get("/tasks", (req, res) => {
    const sessionId = validSession(req);
    const tasks = sessionId
      ? [...store.values()]
          .filter((record) => record.ownerSessionId === sessionId)
          .map((record) => record.task)
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      : [];
    res.json({ tasks });
  });

  app.get("/tasks/:id", (req, res) => {
    const record = ownedRecord(req, req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    return res.json({
      task: record.task,
      events: record.events,
      execution: record.execution,
    });
  });

  app.get("/tasks/:id/receipt", (req, res) => {
    const record = ownedRecord(req, req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    if (!record.execution) return res.status(404).json({ error: "receipt_not_found" });
    return res.json({ execution: record.execution });
  });

  app.post("/session/revoke", (req, res) => {
    const sessionId = validSession(req);
    if (sessionId) sessions.delete(sessionId);
    clearSessionCookie(res);
    return res.status(204).end();
  });

  app.post("/tasks", (req, res) => {
    const parsed = TaskCreateInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input", issues: parsed.error.issues });
    }

    if (
      options.requireProviderCredentials !== false &&
      !process.env.GROQ_API_KEY?.trim() &&
      !process.env.ANTHROPIC_API_KEY?.trim()
    ) {
      return res.status(503).json({
        error: "Set GROQ_API_KEY or ANTHROPIC_API_KEY on the AgentMesh backend and restart it.",
      });
    }

    let sessionId = validSession(req);
    if (!sessionId) {
      sessionId = randomBytes(32).toString("base64url");
      sessions.set(sessionId, { expiresAt: now().getTime() + sessionTtlMs });
      setSessionCookie(res, sessionId);
    }

    const input: TaskCreateInput = parsed.data;
    const id = nanoid(8);
    const createdAt = now().toISOString();
    const task: Task = {
      id,
      title: input.title,
      prompt: input.prompt,
      category: input.category,
      status: "submitted",
      createdAt,
      updatedAt: createdAt,
      participants: [],
    };
    store.set(id, {
      task,
      ownerSessionId: sessionId,
      events: [
        {
          id: `${id}-init`,
          taskId: id,
          type: "task.submitted",
          timestamp: createdAt,
          layer: "system",
          payloadPreview: `New ${input.category} task accepted`,
        },
      ],
      execution: null,
    });
    res.status(201).json({ task });
    void runPipeline(id, task).catch(() => {
      emit({
        taskId: id,
        type: "execution.failed",
        fromAgent: ORCHESTRATOR,
        layer: "system",
        payloadPreview: "Agent discovery or evaluation failed.",
      });
    });
  });

  app.get("/stream/:taskId", (req, res) => {
    const { taskId } = req.params;
    if (!ownedRecord(req, taskId)) return res.status(404).json({ error: "not_found" });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    for (const event of store.get(taskId)?.events ?? []) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    const send = (data: string) => res.write(`data: ${data}\n\n`);
    if (!sseClients.has(taskId)) sseClients.set(taskId, new Set());
    sseClients.get(taskId)?.add(send);
    const ping = setInterval(() => res.write(": ping\n\n"), options.pingIntervalMs ?? 15_000);
    res.on("close", () => {
      clearInterval(ping);
      const clients = sseClients.get(taskId);
      clients?.delete(send);
      if (clients?.size === 0) sseClients.delete(taskId);
    });
  });

  async function runPipeline(taskId: string, task: Task): Promise<void> {
    emit({
      taskId,
      type: "discovery.completed",
      fromAgent: ORCHESTRATOR,
      layer: "stellar",
      payloadPreview: "Reading agent identities from Stellar Testnet account data",
    });

    const agents = await options.providers.discoverAgents();
    const researcher = agents.find((agent) => agent.role === "researcher");
    const evaluator = agents.find((agent) => agent.role === "evaluator");
    const executor = agents.find((agent) => agent.role === "executor");
    if (!researcher || !evaluator || !executor) {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: ORCHESTRATOR,
        layer: "stellar",
        payloadPreview: "Stellar registry is missing a required agent role",
      });
      return;
    }

    emit({
      taskId,
      type: "skill.invoked",
      fromAgent: ORCHESTRATOR,
      toAgent: researcher.name,
      skill: "analyze_token",
      layer: "gensyn",
      payloadPreview: `Invoking analyze_token on ${researcher.name}`,
    });
    const research = (await options.providers.analyzeToken({
      task_id: taskId,
      prompt: task.prompt,
      category: task.category,
    })) as Record<string, unknown>;
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: researcher.name,
      skill: "analyze_token",
      layer: "gensyn",
      payloadPreview: `Research complete: sentiment=${research.sentiment ?? "?"}`,
      data: research,
    });

    emit({
      taskId,
      type: "skill.invoked",
      fromAgent: ORCHESTRATOR,
      toAgent: evaluator.name,
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: "Forwarding findings for risk scoring",
    });
    const risk = (await options.providers.scoreRisk({
      task_id: taskId,
      findings: research,
      threshold: 6,
    })) as Record<string, unknown>;
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: evaluator.name,
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: `Risk score ${risk.risk_score ?? "?"}/10 — ${risk.decision ?? "?"}`,
      data: risk,
    });

    if (risk.decision !== "approved") {
      emit({
        taskId,
        type: "task.completed",
        fromAgent: evaluator.name,
        layer: "system",
        payloadPreview: "Task completed without settlement: risk policy rejected it",
      });
      return;
    }

    emit({
      taskId,
      type: "stellar.authorized",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `Stellar registry confirms ${evaluator.name} is an evaluator`,
    });
    emit({
      taskId,
      type: "execution.requested",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: "Signing XLM payment and audit digest for Stellar Testnet",
    });

    try {
      const result = await options.settle({
        taskId,
        destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
        amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
        participants: [researcher.name, evaluator.name, executor.name],
        riskScore: typeof risk.risk_score === "number" ? risk.risk_score : undefined,
        riskDecision: "approved",
        outcome: "Agent risk policy approved Stellar Testnet settlement",
      });
      emit({
        taskId,
        type: "execution.confirmed",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview: `tx ${result.txHash.slice(0, 14)}… confirmed in ledger ${result.ledger}`,
        data: {
          operationId: result.operationId,
          txHash: result.txHash,
          ledger: result.ledger,
          feeCharged: result.feeCharged,
          logs: [
            `payment ${result.amountXlm} XLM`,
            `audit key ${result.auditKey}`,
            `ledger ${result.ledger}`,
          ],
        },
      });
      emit({
        taskId,
        type: "audit.recorded",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview: `${result.auditKey} recorded with SHA-256 digest`,
        data: { auditKey: result.auditKey, txHash: result.txHash },
      });
      emit({
        taskId,
        type: "task.completed",
        layer: "system",
        payloadPreview: "Stellar Testnet execution pipeline complete",
        data: {
          auditKey: result.auditKey,
          txHash: result.txHash,
          ledger: result.ledger,
        },
      });
    } catch {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview: "Stellar Testnet settlement failed.",
      });
    }
  }

  return app;
}

function updateStatus(task: Task, event: CoordinationEvent): void {
  switch (event.type) {
    case "task.submitted":
      task.status = "submitted";
      break;
    case "discovery.completed":
      if (task.status === "submitted") task.status = "discovering";
      break;
    case "skill.invoked":
      if (task.status === "submitted" || task.status === "discovering") {
        task.status = "coordinating";
      }
      break;
    case "skill.responded":
      if (event.skill === "score_risk" && event.data) {
        task.riskScore = event.data.risk_score as number | undefined;
        task.riskDecision =
          event.data.decision === "approved" || event.data.decision === "rejected"
            ? event.data.decision
            : undefined;
        if (event.data.rationale) task.finalSummary = String(event.data.rationale);
      }
      break;
    case "execution.requested":
      task.status = "execution-pending";
      break;
    case "execution.confirmed":
      task.status = "execution-complete";
      task.executionTxHash = event.data?.txHash as string | undefined;
      task.executionLedger = event.data?.ledger as number | undefined;
      break;
    case "audit.recorded":
      task.auditKey = (event.data?.auditKey as string | undefined) ??
        event.payloadPreview?.split(" ")[0];
      break;
    case "execution.failed":
      task.status = "failed";
      break;
    case "task.completed":
      task.status = "execution-complete";
      break;
  }

  if (event.fromAgent && !task.participants.includes(event.fromAgent)) {
    task.participants.push(event.fromAgent);
  }
}
