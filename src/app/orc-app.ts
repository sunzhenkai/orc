import { HarnixBridge, type AgentExecutionPort } from '../adapters/harnix/bridge.js';
import { FileSecretStore, type SecretStore } from '../adapters/secrets/secret-store.js';
import { SqliteStore } from '../adapters/storage/sqlite-store.js';
import { AgentService } from './agent-service.js';
import { ChatService } from './chat-service.js';
import { DomainService } from './domain-service.js';
import { Orchestrator } from './orchestrator.js';
import { PlannerService } from './planner-service.js';

export interface CreateOrcAppOptions {
  readonly orcHome?: string;
  readonly dbPath?: string;
  readonly secrets?: SecretStore;
  readonly bridge?: AgentExecutionPort;
}

export class OrcApp {
  readonly store: SqliteStore;
  readonly secrets: SecretStore;
  readonly bridge: AgentExecutionPort;
  readonly domains: DomainService;
  readonly agents: AgentService;
  readonly chat: ChatService;
  readonly planner: PlannerService;
  readonly orchestrator: Orchestrator;

  constructor(options: CreateOrcAppOptions = {}) {
    this.store = new SqliteStore({
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
      ...(options.orcHome ? { orcHome: options.orcHome } : {}),
    });
    this.secrets = options.secrets ?? new FileSecretStore(options.orcHome);
    this.bridge = options.bridge ?? new HarnixBridge(this.secrets);
    this.domains = new DomainService(this.store);
    this.agents = new AgentService(this.store, this.secrets, this.bridge);
    this.chat = new ChatService(this.store, this.domains, this.agents, this.bridge);
    this.planner = new PlannerService(this.store, this.domains, this.chat, this.bridge);
    this.orchestrator = new Orchestrator(this.store, this.agents, this.chat, this.planner);
  }

  async close(): Promise<void> {
    await this.bridge.closeAll();
    this.store.close();
  }
}

export function createOrcApp(options: CreateOrcAppOptions = {}): OrcApp {
  return new OrcApp(options);
}
