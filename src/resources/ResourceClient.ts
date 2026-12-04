/**
 * Resource client — Project/Resource CRUD operations.
 *
 * Wraps the GraphQL operations into clean method calls.
 * Manages Process creation, location, resource creation, relations, and metadata.
 */
import { InterfacerConfig } from "../config/config";
import { KeyStorage } from "../config/storage";
import { getInstanceVariables } from "../graphql/instance-variables";
import { GraphQLClient } from "../graphql/GraphQLClient";
import { GraphQLRequestError, type GraphQLResult } from "../graphql/errors";
import * as GQL from "../graphql/operations";
import { prefixedTag } from "../tagging/TaggingClient";
import { TAG_PREFIX } from "../tagging/constants";
import { ProjectType } from "../types/entities";

export interface MetadataPatchOptions {
  /** Compare with a fingerprint from economicResource.metadataHash; not a control epoch. */
  expectedMetadataHash?: string;
}
export interface MetadataPatchResult {
  id: string;
  metadata: Record<string, unknown> | null;
  metadataHash: string;
}

function assertWholeUnits(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new RangeError(`${name} must be a whole number from 1`);
}
function isMetadataMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function metadataError(code: "BAD_USER_INPUT" | "INVALID_RESPONSE"): GraphQLRequestError {
  return new GraphQLRequestError([{message: code === "BAD_USER_INPUT" ? "Invalid metadata fields or precondition." : "Invalid metadata patch response.", extensions: {code}}]);
}

export interface ContributionProposalParams {
  resourceForkedId: string;
  resourceOriginId: string;
  name?: string;
  note?: string;
}
export interface ContributionProposalResult {
  proposalId: string;
  processId: string;
  citeIntentId: string;
  acceptIntentId: string;
  modifyIntentId: string;
  /** The origin's controller, chosen by the server (Person or Organization). */
  ownerId: string;
  /** False when the server returned an existing pending proposal. */
  created: boolean;
}

export interface AcceptContributionResult {
  proposalId: string;
  status: "ACCEPTED";
  citeEventId: string;
  acceptEventId: string;
  modifyEventId: string;
}
function contributionError(code: "BAD_USER_INPUT" | "INVALID_RESPONSE"): GraphQLRequestError {
  return new GraphQLRequestError([{message: code === "BAD_USER_INPUT" ? "Invalid proposal id." : "Invalid acceptContribution response.", extensions: {code}}]);
}
function eventId(value: unknown): string | undefined {
  const id = isMetadataMap(value) ? value.id : undefined;
  return typeof id === "string" && id ? id : undefined;
}

// ─── Types ───────────────────────────────────────────────────────────

export interface CreateProjectParams {
  name: string;
  note?: string;
  tags?: string[];
  repo?: string;
  license?: string;
  images?: Array<{ name: string; hash: string; mimeType: string; extension: string; size: number }>;
  location?: { name: string; address?: string; lat?: number; lng?: number };
  /** Pre-created location ID (avoids duplicate location creation) */
  locationId?: string;
  /** Pre-created process ID (avoids duplicate process creation) */
  processId?: string;
  metadata?: Record<string, unknown>;
  /** Units the owner holds, a whole number from 1 (default 1). */
  quantity?: number;
}

export interface CreateMachineParams {
  name: string;
  /** Machine type, e.g. "3D Printer". Stored as a machine-<slug> tag + metadata. */
  type?: string;
  /** Optional location label (stored in metadata). */
  location?: string;
  /** Short description. */
  note?: string;
  /** Optional image URL (stored in metadata). */
  image?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface CreateDppParams {
  name: string;
  note?: string;
  dppUlid: string;
}

export interface PaginationParams {
  first?: number;
  after?: string;
  last?: number;
  before?: string;
}

export type TraceDppNodeType = "EconomicResource" | "EconomicEvent" | "Process" | string;

/** Recursive node returned by Zenflows' traceDpp resolver. */
export interface TraceDppNode {
  type: TraceDppNodeType;
  node: {
    id?: string;
    name?: string;
    note?: string | null;
    action?: { id?: string; label?: string } | null;
    metadata?: Record<string, unknown> | null;
    [key: string]: unknown;
  };
  children?: TraceDppNode[];
}

export type ResourceFilter = Record<string, unknown>;
export type ProposalFilter = Record<string, unknown>;

// ─── Client ──────────────────────────────────────────────────────────

export class ResourceClient {
  constructor(
    private config: InterfacerConfig,
    private store: KeyStorage,
    private graphql: GraphQLClient
  ) {}

  private get userId(): string {
    const id = this.store.getItem("authId");
    if (!id) throw new Error("Not authenticated");
    return id;
  }

  private async getInstanceVars() {
    return getInstanceVariables(this.graphql);
  }

  // ─── Helpers ───────────────────────────────────────────────────────

  private specIdForType(vars: Awaited<ReturnType<typeof getInstanceVariables>>, type: ProjectType): string {
    switch (type) {
      case ProjectType.DESIGN: return vars.projectDesign.id;
      case ProjectType.PRODUCT: return vars.projectProduct?.id || this.config.specs?.product || "";
      case ProjectType.SERVICE: return vars.projectService?.id || this.config.specs?.service || "";
      case ProjectType.MACHINE: return vars.machine?.id || this.config.specs?.machine || "";
      case ProjectType.DPP: return vars.dpp?.id || this.config.specs?.dpp || "";
    }
  }

  // ─── Process ───────────────────────────────────────────────────────

  async createProcess(name: string): Promise<string> {
    const res = await this.graphql.request<{ createProcess: { process: { id: string } } }>(
      GQL.CREATE_PROCESS,
      { name }
    );
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "createProcess failed");
    return res.data!.createProcess.process.id;
  }

  // ─── Location ──────────────────────────────────────────────────────

  async createLocation(params: {
    name: string;
    address?: string;
    lat?: number;
    lng?: number;
  }): Promise<{ id: string; lat: number; long: number }> {
    const res = await this.graphql.request<{
      createSpatialThing: { spatialThing: { id: string; lat: number; long: number } };
    }>(GQL.CREATE_LOCATION, {
      name: params.name,
      addr: params.address || "",
      lat: params.lat || 0,
      lng: params.lng || 0,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "createLocation failed");
    return res.data!.createSpatialThing.spatialThing;
  }

  // ─── Create Project (Design, Product, Service) ─────────────────────

  async createProject(params: CreateProjectParams & { projectType: ProjectType }): Promise<{ id: string; name: string }> {
    const quantity = params.quantity ?? 1;
    assertWholeUnits(quantity, "quantity");
    const vars = await this.getInstanceVars();
    const specId = this.specIdForType(vars, params.projectType);
    if (!specId) throw new Error(`${params.projectType} spec ID not found in instance variables or config`);
    const processId = params.processId || await this.createProcess(`creation of ${params.name} by owner`);

    let locationId: string | undefined = params.locationId;
    if (!locationId && params.location) {
      const loc = await this.createLocation(params.location);
      locationId = loc.id;
    }

    const variables: Record<string, unknown> = {
      name: params.name,
      note: params.note || "",
      metadata: JSON.stringify(params.metadata || {}),
      agent: this.userId,
      creationTime: new Date().toISOString(),
      location: locationId,
      resourceSpec: specId,
      oneUnit: vars.unitOne,
      quantity,
      images: params.images || [],
      repo: params.repo || "",
      process: processId,
      license: params.license || "",
    };

    // Only pass tags if non-empty — empty [] causes backend errors for resourceClassifiedAs
    if (params.tags && params.tags.length > 0) {
      variables.tags = params.tags;
    }

    const res = await this.graphql.request<{
      createEconomicEvent: { economicEvent: { id: string; resourceInventoriedAs: { id: string; name: string } } };
    }>(GQL.CREATE_PROJECT, variables);

    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "createProject failed");
    return res.data!.createEconomicEvent.economicEvent.resourceInventoriedAs;
  }

  /**
   * Record that the owner now holds `units` more of a resource (e.g. a new
   * batch of a product): one produce event on the existing resource, output of
   * a new process the owner controls. Zenflows refuses it unless the signer is
   * the resource's owner and custodian. Products use the instance's unitOne.
   */
  async addUnits(resourceId: string, units: number): Promise<{ eventId: string; onhand: number }> {
    assertWholeUnits(units, "units");
    const vars = await this.getInstanceVars();
    // A marker in the event's note identifies THIS call: if the answer is lost
    // (network, 5xx, unreadable reply), the write may still have landed, and a
    // second try would count the units twice. The marker tells which happened.
    const marker = `ifu-${randomMarker()}`;
    const process = await this.createProcess(`production of ${units} more units`);
    let res: GraphQLResult<AddUnitsData>;
    try {
      res = await this.graphql.request<AddUnitsData>(GQL.ADD_RESOURCE_UNITS, {
        agent: this.userId,
        process,
        resource: resourceId,
        quantity: units,
        unit: vars.unitOne,
        now: new Date().toISOString(),
        note: `${units} more units (${marker})`,
      });
    } catch (e) {
      if (!isAmbiguous(e)) throw e;
      const landed = await this.findLandedUnits(resourceId, marker);
      if (landed) return landed;
      throw e;
    }
    if (res.errors?.length) {
      if (isAmbiguous(new GraphQLRequestError(res.errors))) {
        const landed = await this.findLandedUnits(resourceId, marker);
        if (landed) return landed;
      } else {
        // Zenflows refused the units (its transaction rolled back): the process
        // made for them stays empty, so remove it. Best effort.
        await this.graphql.request(GQL.DELETE_PROCESS, { id: process }).catch(() => undefined);
      }
      throw new GraphQLRequestError(res.errors, "addUnits failed");
    }
    const event = res.data!.createEconomicEvent.economicEvent;
    return { eventId: event.id, onhand: Number(event.resourceInventoriedAs.onhandQuantity?.hasNumericalValue ?? 0) };
  }

  /** The units event carrying `marker`, if it reached the resource; null if it did not (or can't be told). */
  private async findLandedUnits(resourceId: string, marker: string): Promise<{ eventId: string; onhand: number } | null> {
    try {
      const res = await this.graphql.request<{
        economicResource: {
          onhandQuantity: { hasNumericalValue: string | number } | null;
          previous: { id: string; note: string | null }[] | null;
        } | null;
      }>(GQL.RESOURCE_PREVIOUS_EVENTS, { id: resourceId });
      const resource = res.data?.economicResource;
      const event = resource?.previous?.find(e => e.note?.includes(`(${marker})`));
      return event ? { eventId: event.id, onhand: Number(resource!.onhandQuantity?.hasNumericalValue ?? 0) } : null;
    } catch {
      return null;
    }
  }

  // ─── Create Machine ────────────────────────────────────────────────

  async createMachine(params: CreateMachineParams): Promise<{ id: string; name: string }> {
    const vars = await this.getInstanceVars();
    const machineSpecId = vars.machine?.id || this.config.specs?.machine;
    if (!machineSpecId) throw new Error("Machine spec ID not found in instance variables or config");

    const processId = await this.createProcess(`creation of machine ${params.name}`);

    // Merge prototype fields (type / location / image) into metadata.
    const metadata: Record<string, unknown> = {
      ...(params.type && { machineType: params.type }),
      ...(params.location && { location: params.location }),
      ...(params.image && { image: params.image }),
      ...(params.metadata || {}),
    };

    // Machine type tag enables filtering by machine.
    const tags: string[] = [...(params.tags || [])];
    if (params.type) {
      const typeTag = prefixedTag(TAG_PREFIX.MACHINE, params.type);
      if (typeTag) tags.push(typeTag);
    }

    const variables: Record<string, unknown> = {
      agent: this.userId,
      creationTime: new Date().toISOString(),
      process: processId,
      resourceSpec: machineSpecId,
      unitOne: vars.unitOne,
      name: params.name,
      note: params.note || "",
      metadata: JSON.stringify(metadata),
    };
    if (tags.length > 0) variables.tags = tags;

    const res = await this.graphql.request<{
      createEconomicEvent: { economicEvent: { resourceInventoriedAs: { id: string; name: string } } };
    }>(GQL.CREATE_MACHINE_RESOURCE, variables);

    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "createMachine failed");
    return res.data!.createEconomicEvent.economicEvent.resourceInventoriedAs;
  }

  // ─── Create DPP Resource ───────────────────────────────────────────

  async createDppResource(params: CreateDppParams): Promise<{ id: string; name: string }> {
    const vars = await this.getInstanceVars();
    const dppSpecId = vars.dpp?.id || this.config.specs?.dpp;
    if (!dppSpecId) throw new Error("DPP spec ID not found in instance variables or config");

    const processId = await this.createProcess(`DPP creation for ${params.name}`);

    const res = await this.graphql.request<{
      createEconomicEvent: { economicEvent: { resourceInventoriedAs: { id: string; name: string } } };
    }>(GQL.CREATE_DPP_RESOURCE, {
      agent: this.userId,
      creationTime: new Date().toISOString(),
      process: processId,
      resourceSpec: dppSpecId,
      unitOne: vars.unitOne,
      dppUlid: JSON.stringify({ dppServiceUlid: params.dppUlid }),
      name: params.name,
      note: params.note || "",
    });

    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "createDppResource failed");
    return res.data!.createEconomicEvent.economicEvent.resourceInventoriedAs;
  }

  // ─── Queries ───────────────────────────────────────────────────────

  async getResource(id: string): Promise<unknown> {
    const res = await this.graphql.request<{ economicResource: Record<string, unknown> | null }>(
      GQL.QUERY_RESOURCE,
      { id }
    );
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "getResource failed");
    return res.data?.economicResource ?? null;
  }

  async listResources(filter?: ResourceFilter, pagination?: PaginationParams): Promise<unknown> {
    const res = await this.graphql.request(GQL.FETCH_RESOURCES, {
      ...pagination,
      filter: filter || {},
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "listResources failed");
    return res.data || {};
  }

  async getProjects(filter?: ProposalFilter, pagination?: PaginationParams): Promise<unknown> {
    const res = await this.graphql.request(GQL.QUERY_PROJECTS, {
      ...pagination,
      filter: filter || {},
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "getProjects failed");
    return res.data || {};
  }

  async getMachines(): Promise<unknown> {
    const vars = await this.getInstanceVars();
    const machineSpecId = vars.machine?.id || this.config.specs?.machine;
    if (!machineSpecId) throw new Error("Machine spec ID not found in instance variables or config");
    const res = await this.graphql.request(GQL.QUERY_MACHINES, {
      resourceSpecId: machineSpecId,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "getMachines failed");
    return res.data || {};
  }

  // ─── Relations ─────────────────────────────────────────────────────

  async citeResource(resourceId: string, processId: string): Promise<void> {
    const vars = await this.getInstanceVars();
    const res = await this.graphql.request(GQL.CITE_PROJECT, {
      agent: this.userId,
      creationTime: new Date().toISOString(),
      resource: resourceId,
      process: processId,
      unitOne: vars.unitOne,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "citeResource failed");
  }

  async consumeResource(resourceId: string, processId: string): Promise<void> {
    const vars = await this.getInstanceVars();
    const res = await this.graphql.request(GQL.CONSUME_RESOURCE, {
      agent: this.userId,
      creationTime: new Date().toISOString(),
      resource: resourceId,
      process: processId,
      unitOne: vars.unitOne,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "consumeResource failed");
  }

  async contributeToResource(processId: string, contributionTypeSpecId: string): Promise<void> {
    const vars = await this.getInstanceVars();
    const res = await this.graphql.request(GQL.CONTRIBUTE_TO_PROJECT, {
      agent: this.userId,
      creationTime: new Date().toISOString(),
      process: processId,
      unitOne: vars.unitOne,
      conformsTo: contributionTypeSpecId,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "contribute failed");
  }

  // ─── Metadata ──────────────────────────────────────────────────────

  /**
   * One signed metadata-only mutation: shallow field replacement under the
   * backend row lock, with optional content CAS. No processes/economic events,
   * quantity changes, preflight or retry. Arrays/nested objects replace a field;
   * null is a value, not deletion. Without CAS, overlapping fields are last-write-wins.
   * The token detects differing current content, not ABA or every historical revision.
   */
  async patchMetadata(resourceId: string, fields: Record<string, unknown>, options: MetadataPatchOptions = {}): Promise<MetadataPatchResult> {
    if (typeof resourceId !== "string" || !resourceId.trim() || !isMetadataMap(fields) || !isMetadataMap(options)) throw metadataError("BAD_USER_INPUT");
    const hasExpected = Object.prototype.hasOwnProperty.call(options, "expectedMetadataHash");
    if (hasExpected && (typeof options.expectedMetadataHash !== "string" || !/^[0-9a-f]{64}$/.test(options.expectedMetadataHash))) throw metadataError("BAD_USER_INPUT");
    let serialized: string;
    try {
      serialized = JSON.stringify(fields, (_key, value) => {
        if (value === undefined || ["function", "symbol", "bigint"].includes(typeof value) || (typeof value === "number" && !Number.isFinite(value))) throw metadataError("BAD_USER_INPUT");
        return value;
      });
      if (!isMetadataMap(JSON.parse(serialized))) throw metadataError("BAD_USER_INPUT");
    } catch {
      throw metadataError("BAD_USER_INPUT");
    }
    const result = await this.graphql.request<{patchEconomicResourceMetadata: {economicResource: MetadataPatchResult} | null}>(GQL.PATCH_RESOURCE_METADATA, {
      id: resourceId, fields: serialized, ...(hasExpected ? {expectedMetadataHash: options.expectedMetadataHash} : {}),
    });
    if (result.errors?.length) throw new GraphQLRequestError(result.errors, "patchMetadata failed");
    const resource = result.data?.patchEconomicResourceMetadata?.economicResource;
    if (!resource || resource.id !== resourceId || (resource.metadata !== null && !isMetadataMap(resource.metadata)) || typeof resource.metadataHash !== "string" || !/^[0-9a-f]{64}$/.test(resource.metadataHash)) throw metadataError("INVALID_RESPONSE");
    return resource;
  }


  /** Legacy full replacement through economic events; not an atomic field patch. */
  async updateMetadata(
    resourceId: string,
    metadata: Record<string, unknown>,
    quantity?: { hasNumericalValue: number; hasUnit: string }
  ): Promise<void> {
    const res = await this.graphql.request(GQL.UPDATE_METADATA, {
      process: await this.createProcess(`metadata update`),
      agent: this.userId,
      resource: resourceId,
      quantity: quantity || { hasNumericalValue: 1, hasUnit: (await this.getInstanceVars()).unitOne },
      now: new Date().toISOString(),
      metadata: JSON.stringify(metadata),
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "updateMetadata failed");
  }

  async updateClassifiedAs(resourceId: string, tags: string[]): Promise<void> {
    const res = await this.graphql.request(GQL.UPDATE_RESOURCE_CLASSIFIED_AS, {
      id: resourceId,
      classifiedAs: tags,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "updateClassifiedAs failed");
  }

  async relocateResource(resourceId: string, locationId: string): Promise<void> {
    const vars = await this.getInstanceVars();
    const res = await this.graphql.request(GQL.RELOCATE_PROJECT, {
      process: await this.createProcess(`relocate`),
      agent: this.userId,
      resource: resourceId,
      quantity: { hasNumericalValue: 1, hasUnit: vars.unitOne },
      now: new Date().toISOString(),
      location: locationId,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "relocate failed");
  }

  // ─── Proposals ─────────────────────────────────────────────────────

  /**
   * Create a contribution proposal with one signed mutation; the server writes
   * the process, intents, proposal and links in one transaction, names the
   * origin's controller as owner and returns an existing pending proposal for
   * the same fork and origin (created: false). Never retried by the SDK.
   * Requires zenflows#77.
   */
  async createContributionProposal(params: ContributionProposalParams): Promise<ContributionProposalResult> {
    const ok = (v: unknown) => typeof v === "string" && v.trim().length > 0;
    const optional = (v: unknown) => v === undefined || typeof v === "string";
    if (!isMetadataMap(params) || !ok(params.resourceForkedId) || !ok(params.resourceOriginId) ||
      params.resourceForkedId === params.resourceOriginId || !optional(params.name) || !optional(params.note)) {
      throw new GraphQLRequestError([{message: "Invalid contribution proposal.", extensions: {code: "BAD_USER_INPUT"}}]);
    }
    const variables: Record<string, string> = {fork: params.resourceForkedId, origin: params.resourceOriginId};
    if (params.name !== undefined) variables.name = params.name;
    if (params.note !== undefined) variables.note = params.note;
    const result = await this.graphql.request<{proposeContribution: unknown}>(GQL.PROPOSE_CONTRIBUTION_ATOMIC, variables);
    if (result.errors?.length) throw new GraphQLRequestError(result.errors, "createContributionProposal failed");
    const p = result.data?.proposeContribution;
    const id = (key: string) => (isMetadataMap(p) ? eventId(p[key]) : undefined);
    const [proposalId, processId, citeIntentId, acceptIntentId, modifyIntentId] =
      ["proposal", "process", "citeIntent", "acceptIntent", "modifyIntent"].map(id);
    const ownerId = isMetadataMap(p) && isMetadataMap(p.acceptIntent) ? eventId(p.acceptIntent.receiver) : undefined;
    if (!isMetadataMap(p) || typeof p.created !== "boolean" || !proposalId || !processId || !citeIntentId || !acceptIntentId || !modifyIntentId || !ownerId) {
      throw new GraphQLRequestError([{message: "Invalid proposeContribution response.", extensions: {code: "INVALID_RESPONSE"}}]);
    }
    return {proposalId, processId, citeIntentId, acceptIntentId, modifyIntentId, ownerId, created: p.created};
  }

  /**
   * @deprecated Four non-transactional requests that name a caller-supplied
   * owner: a failure leaves orphans and a retry duplicates. Use
   * createContributionProposal.
   */
  async proposeContribution(params: {
    resourceForkedId: string;
    resourceOriginId: string;
    ownerId: string;
    note: string;
  }): Promise<{ proposalId: string; citeIntentId: string; acceptIntentId: string; modifyIntentId: string }> {
    const vars = await this.getInstanceVars();
    const processId = await this.createProcess("contribution proposal");
    const creationTime = new Date().toISOString();

    // Create intents
    const intentsRes = await this.graphql.request<{
      citeResourceForked: { intent: { id: string } };
      acceptResourceOrigin: { intent: { id: string } };
      modifyResourceOrigin: { intent: { id: string } };
    }>(GQL.PROPOSE_CONTRIBUTION, {
      process: processId,
      owner: params.ownerId,
      proposer: this.userId,
      creationTime,
      resourceForked: params.resourceForkedId,
      unitOne: vars.unitOne,
      resourceOrigin: params.resourceOriginId,
    });
    if (intentsRes.errors?.length) throw new GraphQLRequestError(intentsRes.errors, "proposeContribution intents failed");

    // Create proposal
    const proposalRes = await this.graphql.request<{
      createProposal: { proposal: { id: string } };
    }>(GQL.CREATE_PROPOSAL, {
      name: `Contribution to resource`,
      note: params.note,
    });
    if (proposalRes.errors?.length) throw new GraphQLRequestError(proposalRes.errors, "createProposal failed");

    const proposalId = proposalRes.data!.createProposal.proposal.id;
    const citeIntentId = intentsRes.data!.citeResourceForked.intent.id;
    const acceptIntentId = intentsRes.data!.acceptResourceOrigin.intent.id;
    const modifyIntentId = intentsRes.data!.modifyResourceOrigin.intent.id;

    // Link intents to proposal
    const linkRes = await this.graphql.request(GQL.LINK_CONTRIBUTION_PROPOSAL_INTENT, {
      proposal: proposalId,
      citeIntent: citeIntentId,
      acceptIntent: acceptIntentId,
      modifyIntent: modifyIntentId,
    });
    if (linkRes.errors?.length) throw new GraphQLRequestError(linkRes.errors, "linkIntents failed");

    return { proposalId, citeIntentId, acceptIntentId, modifyIntentId };
  }

  /**
   * Accept a contribution proposal with one signed mutation: the backend writes
   * the events, satisfactions and the origin's new relation in one transaction.
   * Accepting an accepted proposal returns the same events, so a caller may
   * retry after an uncertain outcome; the SDK itself never retries. A rejected
   * or half-accepted proposal fails with CONFLICT. Requires zenflows#76.
   */
  async acceptContribution(proposalId: string): Promise<AcceptContributionResult> {
    if (typeof proposalId !== "string" || !proposalId.trim()) throw contributionError("BAD_USER_INPUT");
    const result = await this.graphql.request<{acceptContribution: unknown}>(GQL.ACCEPT_CONTRIBUTION, {proposalId});
    if (result.errors?.length) throw new GraphQLRequestError(result.errors, "acceptContribution failed");
    const payload = result.data?.acceptContribution;
    const proposal = isMetadataMap(payload) && isMetadataMap(payload.proposal) ? payload.proposal : undefined;
    const citeEventId = isMetadataMap(payload) ? eventId(payload.citeEvent) : undefined;
    const acceptEventId = isMetadataMap(payload) ? eventId(payload.acceptEvent) : undefined;
    const modifyEventId = isMetadataMap(payload) ? eventId(payload.modifyEvent) : undefined;
    if (!proposal || proposal.id !== proposalId || proposal.status !== "ACCEPTED" || !citeEventId || !acceptEventId || !modifyEventId) {
      throw contributionError("INVALID_RESPONSE");
    }
    return {proposalId, status: "ACCEPTED", citeEventId, acceptEventId, modifyEventId};
  }

  /**
   * @deprecated Two non-transactional requests: a failure between them leaves
   * committed events and a retry duplicates them. Use acceptContribution.
   */
  async acceptProposal(params: {
    proposalId: string;
    citeIntentId: string;
    acceptIntentId: string;
    modifyIntentId: string;
    resourceForkedId: string;
    resourceOriginId: string;
    ownerId: string;
    proposerId: string;
    newMetadata: Record<string, unknown>;
  }): Promise<void> {
    const vars = await this.getInstanceVars();
    const processId = await this.createProcess("accept contribution");

    // Execute events
    const eventsRes = await this.graphql.request<{
      cite: { economicEvent: { id: string } };
      accept: { economicEvent: { id: string } };
      modify: { economicEvent: { id: string } };
    }>(GQL.ACCEPT_PROPOSAL, {
      process: processId,
      owner: params.ownerId,
      proposer: params.proposerId,
      unitOne: vars.unitOne,
      resourceForked: params.resourceForkedId,
      resourceOrigin: params.resourceOriginId,
      creationTime: new Date().toISOString(),
      metadata: JSON.stringify(params.newMetadata),
    });
    if (eventsRes.errors?.length) throw new GraphQLRequestError(eventsRes.errors, "acceptProposal events failed");

    // Satisfy intents
    const satRes = await this.graphql.request(GQL.SATISFY_INTENTS, {
      unitOne: vars.unitOne,
      intentCited: params.citeIntentId,
      intentAccepted: params.acceptIntentId,
      intentModify: params.modifyIntentId,
      eventCite: eventsRes.data!.cite.economicEvent.id,
      eventAccept: eventsRes.data!.accept.economicEvent.id,
      eventModify: eventsRes.data!.modify.economicEvent.id,
    });
    if (satRes.errors?.length) throw new GraphQLRequestError(satRes.errors, "satisfyIntents failed");
  }

  async getTraceDpp(id: string): Promise<TraceDppNode[]> {
    const res = await this.graphql.request<{
      economicResource: { traceDpp?: unknown } | null;
    }>(GQL.QUERY_RESOURCE_TRACE_DPP, { id });

    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "getTraceDpp failed");

    const traceDpp = res.data?.economicResource?.traceDpp;
    return Array.isArray(traceDpp) ? (traceDpp as TraceDppNode[]) : [];
  }

  async rejectProposal(intentCite: string, intentAccept: string, intentModify: string): Promise<void> {
    const res = await this.graphql.request(GQL.REJECT_PROPOSAL, {
      intentCite, intentAccept, intentModify,
    });
    if (res.errors?.length) throw new GraphQLRequestError(res.errors, "rejectProposal failed");
  }
}

type AddUnitsData = {
  createEconomicEvent: {
    economicEvent: {
      id: string;
      resourceInventoriedAs: { id: string; onhandQuantity: { hasNumericalValue: string | number } | null };
    };
  };
};

/** Failures after which the write may or may not have been committed. */
function isAmbiguous(error: unknown): boolean {
  if (!(error instanceof GraphQLRequestError)) return false;
  return error.graphQLErrors.some(e => {
    const ext = (e.extensions ?? {}) as { code?: string; httpStatus?: number };
    return ext.code === "NETWORK_ERROR" || ext.code === "INVALID_RESPONSE" || (ext.httpStatus ?? 0) >= 500;
  });
}

function randomMarker(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
