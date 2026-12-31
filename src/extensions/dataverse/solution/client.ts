import {
  PUBLISH_TIMEOUT_MS,
  createDataverseHeaders,
  escapeODataString,
  fetchWithRetry,
  getDataverseErrorMessage,
  normalizeApiBaseUrl,
} from "../http.js";

import type { DataverseSolutionComponent, DataverseSolutionInfo, PrivilegeDepth } from "./types.js";

type JsonObject = Record<string, unknown>;

type FetchOptions = {
  timeoutMs?: number;
  retryTimeouts?: boolean;
};

const PRIVILEGE_CHUNK_SIZE = 20;

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }

  return result;
}

export type SolutionClientOptions = {
  apiBaseUrl?: string;
  solutionUniqueName?: string;
};

export type BusinessUnitInfo = {
  businessunitid: string;
  name: string;
  parentbusinessunitid?: string;
};

export type RoleInfo = {
  roleid: string;
  name: string;
  businessunitid?: string;
  ismanaged?: boolean;
  iscustomizable?: boolean;
};

export type RolePrivilegeInfo = {
  name: string;
  depth: PrivilegeDepth;
  privilegeid: string;
};

export type WorkflowInfo = {
  workflowid: string;
  name: string;
  description?: string;
  category?: number;
  statecode?: number;
  statuscode?: number;
  ismanaged?: boolean;
  clientdata?: string;
  connectionreferences?: string;
  clientdataiscompressed?: boolean;
  primaryentity?: string;
  modernflowtype?: number;
};

export type ConnectionReferenceInfo = {
  connectionreferenceid: string;
  connectionreferencelogicalname: string;
  connectionreferencedisplayname?: string;
  connectorid?: string;
  connectionid?: string;
};

export type EnvironmentVariableDefinitionInfo = {
  environmentvariabledefinitionid: string;
  schemaname: string;
  displayname?: string;
  description?: string;
  type?: number;
  defaultvalue?: string;
  isrequired?: boolean;
  ismanaged?: boolean;
};

export type EnvironmentVariableValueInfo = {
  environmentvariablevalueid: string;
  value?: string;
  environmentvariabledefinitionid?: string;
};

export type EntityAttributeInfo = {
  logicalName: string;
  schemaName?: string;
  attributeTypeName?: string;
  attributeType?: string;
  /** Set on lookup shadow columns such as <lookup>name / <lookup>yominame. */
  attributeOf?: string;
  isCustomAttribute?: boolean;
  isPrimaryName?: boolean;
  isManaged?: boolean;
  isCustomizable?: boolean;
  displayName?: string;
  description?: string;
  requiredLevel?: string;
  maxLength?: number;
  format?: string;
  precision?: number;
  minValue?: number;
  maxValue?: number;
  autoNumberFormat?: string;
  defaultValue?: unknown;
};

export type EntityInfo = {
  logicalName: string;
  displayName?: string;
  displayCollectionName?: string;
  description?: string;
  ownershipType?: string;
  isCustomEntity?: boolean;
  isManaged?: boolean;
  primaryNameAttribute?: string;
  attributes: Map<string, EntityAttributeInfo>;
};

function firstLabel(value: unknown): string | undefined {
  if (value == null || typeof value !== "object") {
    return undefined;
  }

  const labels = (value as JsonObject).LocalizedLabels;

  if (Array.isArray(labels)) {
    for (const label of labels) {
      if (label != null && typeof label === "object") {
        const text = (label as JsonObject).Label;

        if (typeof text === "string" && text.length > 0) {
          return text;
        }
      }
    }
  }

  const userLabel = (value as JsonObject).UserLocalizedLabel;

  if (userLabel != null && typeof userLabel === "object") {
    const text = (userLabel as JsonObject).Label;

    if (typeof text === "string") {
      return text;
    }
  }

  return undefined;
}

function boolValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }

  if (
    value != null &&
    typeof value === "object" &&
    typeof (value as JsonObject).Value === "boolean"
  ) {
    return (value as JsonObject).Value as boolean;
  }

  return undefined;
}

function menuValue(value: unknown): string | undefined {
  if (value == null) {
    return undefined;
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "object" && typeof (value as JsonObject).Value === "string") {
    return (value as JsonObject).Value as string;
  }

  return undefined;
}

function optionLabel(value: unknown): string | undefined {
  return firstLabel(value);
}

export class DataverseSolutionClient {
  private readonly apiBaseUrl: string;
  private readonly solutionUniqueName?: string;

  constructor(options: SolutionClientOptions = {}) {
    this.apiBaseUrl = normalizeApiBaseUrl(options.apiBaseUrl);
    this.solutionUniqueName = options.solutionUniqueName?.trim() || undefined;
  }

  get apiUrl(): string {
    return `${this.apiBaseUrl}/api/data/v9.2`;
  }

  private headers(extra: Record<string, string> = {}): Headers {
    const headers = createDataverseHeaders(this.solutionUniqueName);

    for (const [key, value] of Object.entries(extra)) {
      headers.set(key, value);
    }

    return headers;
  }

  async request(
    path: string,
    init: RequestInit = {},
    options: FetchOptions = {},
  ): Promise<Response> {
    return fetchWithRetry(
      `${this.apiUrl}${path}`,
      { ...init, headers: init.headers ?? this.headers() },
      options,
    );
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
    options: FetchOptions = {},
  ): Promise<T> {
    const response = await this.request(path, init, options);

    if (!response.ok) {
      throw new Error(
        `${init.method ?? "GET"} ${path}: ${await getDataverseErrorMessage(response)}`,
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  private async requestVoid(
    path: string,
    init: RequestInit = {},
    options: FetchOptions = {},
  ): Promise<void> {
    const response = await this.request(path, init, options);

    if (!response.ok) {
      throw new Error(
        `${init.method ?? "GET"} ${path}: ${await getDataverseErrorMessage(response)}`,
      );
    }
  }

  async listSolutions(): Promise<DataverseSolutionInfo[]> {
    const baseSearch = new URLSearchParams({
      $select: "solutionid,uniquename,friendlyname,version,ismanaged,isvisible",
      $filter: "isvisible eq true",
      $orderby: "friendlyname",
      $top: "200",
    });
    const search = new URLSearchParams(baseSearch);
    search.set("$expand", "publisherid($select=uniquename,customizationprefix,friendlyname)");
    type SolutionPage = {
      value?: Array<{
        solutionid?: string;
        uniquename?: string;
        friendlyname?: string;
        version?: string;
        ismanaged?: boolean;
        isvisible?: boolean;
        publisherid?: {
          uniquename?: string;
          customizationprefix?: string;
          friendlyname?: string;
        };
      }>;
    };
    let body: SolutionPage;

    try {
      body = await this.requestJson<SolutionPage>(`/solutions?${search.toString()}`);
    } catch {
      body = await this.requestJson<SolutionPage>(`/solutions?${baseSearch.toString()}`);
    }

    return (body.value ?? [])
      .filter((item) => typeof item.solutionid === "string" && typeof item.uniquename === "string")
      .map((item) => ({
        solutionid: item.solutionid as string,
        uniquename: item.uniquename as string,
        friendlyname: item.friendlyname,
        version: item.version,
        ismanaged: item.ismanaged,
        isvisible: item.isvisible,
        publisherUniqueName: item.publisherid?.uniquename,
        publisherPrefix: item.publisherid?.customizationprefix,
      }));
  }

  async getSolution(uniqueName: string): Promise<DataverseSolutionInfo | undefined> {
    const baseSearch = new URLSearchParams({
      $select: "solutionid,uniquename,friendlyname,version,ismanaged,isvisible",
      $filter: `uniquename eq '${escapeODataString(uniqueName)}'`,
      $top: "1",
    });
    const search = new URLSearchParams(baseSearch);
    search.set("$expand", "publisherid($select=uniquename,customizationprefix,friendlyname)");
    type SolutionPage = {
      value?: Array<{
        solutionid?: string;
        uniquename?: string;
        friendlyname?: string;
        version?: string;
        ismanaged?: boolean;
        isvisible?: boolean;
        publisherid?: {
          uniquename?: string;
          customizationprefix?: string;
          friendlyname?: string;
        };
      }>;
    };
    let body: SolutionPage;

    try {
      body = await this.requestJson<SolutionPage>(`/solutions?${search.toString()}`);
    } catch {
      body = await this.requestJson<SolutionPage>(`/solutions?${baseSearch.toString()}`);
    }

    const item = body.value?.[0];

    if (item?.solutionid == null || item.uniquename == null) {
      return undefined;
    }

    return {
      solutionid: item.solutionid,
      uniquename: item.uniquename,
      friendlyname: item.friendlyname,
      version: item.version,
      ismanaged: item.ismanaged,
      isvisible: item.isvisible,
      publisherUniqueName: item.publisherid?.uniquename,
      publisherPrefix: item.publisherid?.customizationprefix,
    };
  }

  async getPublisher(
    uniqueName: string,
  ): Promise<{ publisherid: string; customizationprefix?: string } | undefined> {
    const search = new URLSearchParams({
      $select: "publisherid,uniquename,customizationprefix",
      $filter: `uniquename eq '${escapeODataString(uniqueName)}'`,
      $top: "1",
    });
    const body = await this.requestJson<{
      value?: Array<{ publisherid?: string; customizationprefix?: string }>;
    }>(`/publishers?${search.toString()}`);
    const item = body.value?.[0];

    return item?.publisherid == null
      ? undefined
      : { publisherid: item.publisherid, customizationprefix: item.customizationprefix };
  }

  async ensurePublisher(input: {
    uniqueName: string;
    displayName?: string;
    prefix: string;
    optionValuePrefix: number;
  }): Promise<{ publisherid: string; customizationprefix?: string }> {
    const existing = await this.getPublisher(input.uniqueName);

    if (existing != null) {
      return existing;
    }

    await this.requestVoid("/publishers", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        uniquename: input.uniqueName,
        friendlyname: input.displayName ?? input.uniqueName,
        customizationprefix: input.prefix,
        customizationoptionvalueprefix: input.optionValuePrefix,
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const created = await this.getPublisher(input.uniqueName);

    if (created == null) {
      throw new Error(`Publisher "${input.uniqueName}" was created but could not be read back.`);
    }

    return created;
  }

  async ensureSolution(input: {
    uniqueName: string;
    displayName?: string;
    version: string;
    publisherId: string;
  }): Promise<DataverseSolutionInfo> {
    const existing = await this.getSolution(input.uniqueName);

    if (existing != null) {
      return existing;
    }

    await this.requestVoid("/solutions", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        uniquename: input.uniqueName,
        friendlyname: input.displayName ?? input.uniqueName,
        version: input.version,
        "publisherid@odata.bind": `/publishers(${input.publisherId})`,
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const created = await this.getSolution(input.uniqueName);

    if (created == null) {
      throw new Error(`Solution "${input.uniqueName}" was created but could not be read back.`);
    }

    return created;
  }

  async updateSolutionVersion(solutionId: string, version: string): Promise<void> {
    await this.requestVoid(`/solutions(${solutionId})`, {
      method: "PATCH",
      headers: this.headers({ "If-Match": "*" }),
      body: JSON.stringify({ version }),
    });
  }

  async getSolutionComponents(solutionId: string): Promise<DataverseSolutionComponent[]> {
    const search = new URLSearchParams({
      $select: "componenttype,objectid,rootsolutioncomponentid",
      $filter: `_solutionid_value eq ${solutionId}`,
      $top: "5000",
    });
    const result: DataverseSolutionComponent[] = [];
    let next: string | undefined = `/solutioncomponents?${search.toString()}`;

    while (next != null) {
      const body: {
        value?: Array<{
          componenttype?: number;
          objectid?: string;
          rootsolutioncomponentid?: string;
        }>;
        "@odata.nextLink"?: string;
      } = await this.requestJson(next);

      for (const item of body.value ?? []) {
        if (typeof item.componenttype === "number" && typeof item.objectid === "string") {
          result.push({
            componenttype: item.componenttype,
            objectid: item.objectid,
            rootsolutioncomponentid: item.rootsolutioncomponentid,
          });
        }
      }

      const nextLink = body["@odata.nextLink"];
      next =
        typeof nextLink === "string"
          ? nextLink.startsWith(this.apiUrl)
            ? nextLink.slice(this.apiUrl.length)
            : nextLink.startsWith("/")
              ? nextLink
              : undefined
          : undefined;
    }

    return result;
  }

  async addSolutionComponent(componentId: string, componentType: number): Promise<void> {
    if (this.solutionUniqueName == null) {
      return;
    }

    const response = await this.request("/AddSolutionComponent", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        ComponentId: componentId,
        ComponentType: componentType,
        SolutionUniqueName: this.solutionUniqueName,
        AddRequiredComponents: false,
      }),
    });

    if (!response.ok) {
      const message = await getDataverseErrorMessage(response);

      /* Adding an already-associated component is harmless; tolerate that case. */
      if (!/already|exist|associated/i.test(message)) {
        throw new Error(`Unable to add component to the solution: ${message}`);
      }
    }
  }

  async getBusinessUnits(): Promise<BusinessUnitInfo[]> {
    const search = new URLSearchParams({
      $select: "businessunitid,name,_parentbusinessunitid_value",
      $top: "5000",
    });
    const body = await this.requestJson<{
      value?: Array<{
        businessunitid?: string;
        name?: string;
        _parentbusinessunitid_value?: string;
      }>;
    }>(`/businessunits?${search.toString()}`);

    return (body.value ?? [])
      .filter(
        (
          item,
        ): item is { businessunitid: string; name: string; _parentbusinessunitid_value?: string } =>
          typeof item.businessunitid === "string" && typeof item.name === "string",
      )
      .map((item) => ({
        businessunitid: item.businessunitid,
        name: item.name,
        parentbusinessunitid: item._parentbusinessunitid_value,
      }));
  }

  async getRootBusinessUnit(): Promise<BusinessUnitInfo> {
    const units = await this.getBusinessUnits();
    const root = units.find((unit) => unit.parentbusinessunitid == null);

    if (root == null) {
      throw new Error("Could not resolve the root business unit.");
    }

    return root;
  }

  async resolveBusinessUnit(value?: string): Promise<BusinessUnitInfo> {
    const units = await this.getBusinessUnits();

    if (value == null || value.trim().length === 0) {
      const root = units.find((unit) => unit.parentbusinessunitid == null);

      if (root == null) {
        throw new Error("Could not resolve the root business unit.");
      }

      return root;
    }

    const normalized = value.trim().toLowerCase();
    const match = units.find(
      (unit) =>
        unit.businessunitid.toLowerCase() === normalized || unit.name.toLowerCase() === normalized,
    );

    if (match == null) {
      throw new Error(`Business unit "${value}" was not found.`);
    }

    return match;
  }

  async getPrivileges(
    names: string[],
  ): Promise<Map<string, { privilegeid: string; name: string }>> {
    const result = new Map<string, { privilegeid: string; name: string }>();
    const unique = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0))];

    for (const chunk of chunks(unique, PRIVILEGE_CHUNK_SIZE)) {
      const filter = chunk.map((name) => `name eq '${escapeODataString(name)}'`).join(" or ");
      const search = new URLSearchParams({
        $select: "privilegeid,name",
        $filter: filter,
      });
      const body = await this.requestJson<{
        value?: Array<{ privilegeid?: string; name?: string }>;
      }>(`/privileges?${search.toString()}`);

      for (const item of body.value ?? []) {
        if (typeof item.privilegeid === "string" && typeof item.name === "string") {
          result.set(item.name.toLowerCase(), {
            privilegeid: item.privilegeid,
            name: item.name,
          });
        }
      }
    }

    return result;
  }

  async getRole(roleId: string): Promise<RoleInfo | undefined> {
    const search = new URLSearchParams({
      $select: "roleid,name,_businessunitid_value,ismanaged,iscustomizable",
      $filter: `roleid eq ${roleId}`,
    });
    const body = await this.requestJson<{
      value?: Array<{
        roleid?: string;
        name?: string;
        _businessunitid_value?: string;
        ismanaged?: boolean;
        iscustomizable?: boolean;
      }>;
    }>(`/roles?${search.toString()}`);

    return this.mapRole(body.value?.[0]);
  }

  async findRole(name: string, businessUnitId: string): Promise<RoleInfo | undefined> {
    const search = new URLSearchParams({
      $select: "roleid,name,_businessunitid_value,ismanaged,iscustomizable",
      $filter: `name eq '${escapeODataString(name)}' and _businessunitid_value eq ${businessUnitId}`,
      $top: "1",
    });
    const body = await this.requestJson<{
      value?: Array<{
        roleid?: string;
        name?: string;
        _businessunitid_value?: string;
        ismanaged?: boolean;
        iscustomizable?: boolean;
      }>;
    }>(`/roles?${search.toString()}`);

    return this.mapRole(body.value?.[0]);
  }

  private mapRole(item?: {
    roleid?: string;
    name?: string;
    _businessunitid_value?: string;
    ismanaged?: boolean;
    iscustomizable?: boolean;
  }): RoleInfo | undefined {
    if (item?.roleid == null || item.name == null) {
      return undefined;
    }

    return {
      roleid: item.roleid,
      name: item.name,
      businessunitid: item._businessunitid_value,
      ismanaged: item.ismanaged,
      iscustomizable: item.iscustomizable,
    };
  }

  async getRolePrivileges(roleId: string): Promise<RolePrivilegeInfo[]> {
    const search = new URLSearchParams({
      $select: "privilegedepthmask,privilegeid",
      $filter: `roleid eq ${roleId}`,
      $top: "5000",
    });
    const body = await this.requestJson<{
      value?: Array<{ privilegedepthmask?: number; privilegeid?: string }>;
    }>(`/roleprivilegescollection?${search.toString()}`);

    const privilegeIds = [
      ...new Set(
        (body.value ?? [])
          .map((item) => item.privilegeid)
          .filter((id): id is string => typeof id === "string"),
      ),
    ];
    const names = new Map<string, string>();

    for (const chunk of chunks(privilegeIds, PRIVILEGE_CHUNK_SIZE)) {
      const filter = chunk.map((id) => `privilegeid eq ${id}`).join(" or ");
      const privilegeBody = await this.requestJson<{
        value?: Array<{ privilegeid?: string; name?: string }>;
      }>(`/privileges?$select=privilegeid,name&$filter=${encodeURIComponent(filter)}`);

      for (const item of privilegeBody.value ?? []) {
        if (typeof item.privilegeid === "string" && typeof item.name === "string") {
          names.set(item.privilegeid, item.name);
        }
      }
    }

    const result: RolePrivilegeInfo[] = [];

    for (const item of body.value ?? []) {
      if (item.privilegeid == null) {
        continue;
      }

      const depth = depthFromMaskValue(item.privilegedepthmask);
      const name = names.get(item.privilegeid);

      if (depth != null && name != null) {
        result.push({
          name,
          depth,
          privilegeid: item.privilegeid,
        });
      }
    }

    return result;
  }

  async createRole(name: string, businessUnitId: string): Promise<RoleInfo> {
    const body = await this.requestJson<{ roleid?: string }>("/roles", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        name,
        "businessunitid@odata.bind": `/businessunits(${businessUnitId})`,
      }),
    });

    if (typeof body?.roleid === "string") {
      return { roleid: body.roleid, name, businessunitid: businessUnitId };
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
    const created = await this.findRole(name, businessUnitId);

    if (created == null) {
      throw new Error(`Role "${name}" was created but could not be read back.`);
    }

    return created;
  }

  async replaceRolePrivileges(
    roleId: string,
    privileges: { PrivilegeId: string; Depth: PrivilegeDepth; BusinessUnitId: string }[],
  ): Promise<void> {
    await this.requestVoid(`/roles(${roleId})/Microsoft.Dynamics.CRM.ReplacePrivilegesRole`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ Privileges: privileges }),
    });
  }

  async addRolePrivileges(
    roleId: string,
    privileges: { PrivilegeId: string; Depth: PrivilegeDepth; BusinessUnitId: string }[],
  ): Promise<void> {
    await this.requestVoid(`/roles(${roleId})/Microsoft.Dynamics.CRM.AddPrivilegesRole`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ Privileges: privileges }),
    });
  }

  async getWorkflow(workflowId: string): Promise<WorkflowInfo | undefined> {
    const search = new URLSearchParams({
      $select:
        "workflowid,name,description,category,statecode,statuscode,ismanaged,clientdata,connectionreferences,clientdataiscompressed,primaryentity,modernflowtype",
      $filter: `workflowid eq ${workflowId}`,
    });
    const body = await this.requestJson<{
      value?: Array<Record<string, unknown>>;
    }>(`/workflows?${search.toString()}`);

    return this.mapWorkflow(body.value?.[0]);
  }

  async findWorkflowsByName(name: string): Promise<WorkflowInfo[]> {
    const search = new URLSearchParams({
      $select:
        "workflowid,name,description,category,statecode,statuscode,ismanaged,clientdata,connectionreferences,clientdataiscompressed,primaryentity,modernflowtype",
      $filter: `category eq 5 and name eq '${escapeODataString(name)}'`,
    });
    const body = await this.requestJson<{ value?: Array<Record<string, unknown>> }>(
      `/workflows?${search.toString()}`,
    );

    return (body.value ?? [])
      .map((item) => this.mapWorkflow(item))
      .filter((item): item is WorkflowInfo => item != null);
  }

  private mapWorkflow(item?: Record<string, unknown>): WorkflowInfo | undefined {
    if (item == null || typeof item.workflowid !== "string" || typeof item.name !== "string") {
      return undefined;
    }

    return {
      workflowid: item.workflowid,
      name: item.name,
      description: typeof item.description === "string" ? item.description : undefined,
      category: typeof item.category === "number" ? item.category : undefined,
      statecode: typeof item.statecode === "number" ? item.statecode : undefined,
      statuscode: typeof item.statuscode === "number" ? item.statuscode : undefined,
      ismanaged: typeof item.ismanaged === "boolean" ? item.ismanaged : undefined,
      clientdata: typeof item.clientdata === "string" ? item.clientdata : undefined,
      connectionreferences:
        typeof item.connectionreferences === "string" ? item.connectionreferences : undefined,
      clientdataiscompressed:
        typeof item.clientdataiscompressed === "boolean" ? item.clientdataiscompressed : undefined,
      primaryentity: typeof item.primaryentity === "string" ? item.primaryentity : undefined,
      modernflowtype: typeof item.modernflowtype === "number" ? item.modernflowtype : undefined,
    };
  }

  async createWorkflow(payload: JsonObject): Promise<WorkflowInfo> {
    const body = await this.requestJson<{ workflowid?: string }>("/workflows", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });

    if (typeof body?.workflowid === "string") {
      return {
        workflowid: body.workflowid,
        name: typeof payload.name === "string" ? payload.name : "",
      };
    }

    const name = typeof payload.name === "string" ? payload.name : "";
    await new Promise((resolve) => setTimeout(resolve, 300));
    const created = await this.findWorkflowsByName(name);

    if (created.length === 0) {
      throw new Error(`Cloud flow "${name}" was created but could not be read back.`);
    }

    return created[0]!;
  }

  async updateWorkflow(workflowId: string, payload: JsonObject): Promise<void> {
    await this.requestVoid(`/workflows(${workflowId})`, {
      method: "PATCH",
      headers: this.headers({ "If-Match": "*" }),
      body: JSON.stringify(payload),
    });
  }

  async getConnectionReference(logicalName: string): Promise<ConnectionReferenceInfo | undefined> {
    const search = new URLSearchParams({
      $select:
        "connectionreferenceid,connectionreferencelogicalname,connectionreferencedisplayname,connectorid,connectionid",
      $filter: `connectionreferencelogicalname eq '${escapeODataString(logicalName)}'`,
      $top: "1",
    });
    const body = await this.requestJson<{
      value?: Array<{
        connectionreferenceid?: string;
        connectionreferencelogicalname?: string;
        connectionreferencedisplayname?: string;
        connectorid?: string;
        connectionid?: string;
      }>;
    }>(`/connectionreferences?${search.toString()}`);
    const item = body.value?.[0];

    if (item?.connectionreferenceid == null || item.connectionreferencelogicalname == null) {
      return undefined;
    }

    return {
      connectionreferenceid: item.connectionreferenceid,
      connectionreferencelogicalname: item.connectionreferencelogicalname,
      connectionreferencedisplayname: item.connectionreferencedisplayname,
      connectorid: item.connectorid,
      connectionid: item.connectionid,
    };
  }

  async createConnectionReference(input: {
    logicalName: string;
    displayName?: string;
    connectorId: string;
    connectionId?: string;
  }): Promise<void> {
    await this.requestVoid("/connectionreferences", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        connectionreferencelogicalname: input.logicalName,
        connectionreferencedisplayname: input.displayName ?? input.logicalName,
        connectorid: input.connectorId,
        ...(input.connectionId == null ? {} : { connectionid: input.connectionId }),
      }),
    });
  }

  async updateConnectionReference(
    connectionReferenceId: string,
    payload: JsonObject,
  ): Promise<void> {
    await this.requestVoid(`/connectionreferences(${connectionReferenceId})`, {
      method: "PATCH",
      headers: this.headers({ "If-Match": "*" }),
      body: JSON.stringify(payload),
    });
  }

  async getEnvironmentVariableDefinitionsByNames(
    schemaNames: string[],
  ): Promise<EnvironmentVariableDefinitionInfo[]> {
    if (schemaNames.length === 0) {
      return [];
    }

    const results: EnvironmentVariableDefinitionInfo[] = [];

    for (const chunk of chunks(schemaNames, PRIVILEGE_CHUNK_SIZE)) {
      const filter = chunk.map((name) => `schemaname eq '${escapeODataString(name)}'`).join(" or ");
      const body = await this.requestJson<{
        value?: Array<{
          environmentvariabledefinitionid?: string;
          schemaname?: string;
          displayname?: string;
          description?: string;
          type?: number;
          defaultvalue?: string;
          isrequired?: boolean;
          ismanaged?: boolean;
        }>;
      }>(
        `/environmentvariabledefinitions?$select=environmentvariabledefinitionid,schemaname,displayname,description,type,defaultvalue,isrequired,ismanaged&$filter=${encodeURIComponent(filter)}`,
      );

      for (const item of body.value ?? []) {
        if (
          typeof item.environmentvariabledefinitionid === "string" &&
          typeof item.schemaname === "string"
        ) {
          results.push({
            environmentvariabledefinitionid: item.environmentvariabledefinitionid,
            schemaname: item.schemaname,
            displayname: item.displayname,
            description: item.description,
            type: item.type,
            defaultvalue: item.defaultvalue,
            isrequired: item.isrequired,
            ismanaged: item.ismanaged,
          });
        }
      }
    }

    return results;
  }

  async getEnvironmentVariableValues(
    definitionIds: string[],
  ): Promise<EnvironmentVariableValueInfo[]> {
    if (definitionIds.length === 0) {
      return [];
    }

    const results: EnvironmentVariableValueInfo[] = [];

    for (const chunk of chunks(definitionIds, PRIVILEGE_CHUNK_SIZE)) {
      const filter = chunk
        .map((id) => `_environmentvariabledefinitionid_value eq ${id}`)
        .join(" or ");
      const body = await this.requestJson<{
        value?: Array<{
          environmentvariablevalueid?: string;
          value?: string;
          _environmentvariabledefinitionid_value?: string;
        }>;
      }>(
        `/environmentvariablevalues?$select=environmentvariablevalueid,value,_environmentvariabledefinitionid_value&$filter=${encodeURIComponent(filter)}`,
      );

      for (const item of body.value ?? []) {
        if (typeof item.environmentvariablevalueid === "string") {
          results.push({
            environmentvariablevalueid: item.environmentvariablevalueid,
            value: item.value,
            environmentvariabledefinitionid: item._environmentvariabledefinitionid_value,
          });
        }
      }
    }

    return results;
  }

  async createEnvironmentVariableDefinition(payload: JsonObject): Promise<void> {
    await this.requestVoid("/environmentvariabledefinitions", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
  }

  async updateEnvironmentVariableDefinition(
    definitionId: string,
    payload: JsonObject,
  ): Promise<void> {
    await this.requestVoid(`/environmentvariabledefinitions(${definitionId})`, {
      method: "PATCH",
      headers: this.headers({ "If-Match": "*" }),
      body: JSON.stringify(payload),
    });
  }

  async createEnvironmentVariableValue(payload: JsonObject): Promise<void> {
    await this.requestVoid("/environmentvariablevalues", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
  }

  async updateEnvironmentVariableValue(valueId: string, payload: JsonObject): Promise<void> {
    await this.requestVoid(`/environmentvariablevalues(${valueId})`, {
      method: "PATCH",
      headers: this.headers({ "If-Match": "*" }),
      body: JSON.stringify(payload),
    });
  }

  async getEntity(logicalName: string, detailed = false): Promise<EntityInfo | undefined> {
    const attributeSelect = detailed
      ? "LogicalName,SchemaName,AttributeType,AttributeTypeName,AttributeOf,IsCustomAttribute,IsPrimaryName,IsManaged,IsCustomizable,DisplayName,Description,RequiredLevel,MaxLength,Format,FormatName,Precision,MinValue,MaxValue,AutoNumberFormat,DefaultValue"
      : "LogicalName,SchemaName,AttributeType,AttributeTypeName,AttributeOf,IsCustomAttribute,IsPrimaryName,IsManaged,IsCustomizable";
    const search = new URLSearchParams({
      $select:
        "LogicalName,SchemaName,DisplayName,DisplayCollectionName,Description,OwnershipType,IsCustomEntity,IsManaged,PrimaryNameAttribute",
      $expand: `Attributes($select=${attributeSelect})`,
    });
    const response = await this.request(
      `/EntityDefinitions(LogicalName='${escapeODataString(logicalName)}')?${search.toString()}`,
    );

    if (response.status === 404) {
      return undefined;
    }

    if (response.status === 400 && detailed) {
      return this.getEntity(logicalName, false);
    }

    if (!response.ok) {
      throw new Error(
        `Unable to read table "${logicalName}": ${await getDataverseErrorMessage(response)}`,
      );
    }

    const body = (await response.json()) as {
      value?: Array<Record<string, unknown>>;
    } & Record<string, unknown>;
    const record = body.value?.[0] ?? body;
    const attributes = new Map<string, EntityAttributeInfo>();

    for (const attribute of (record.Attributes as Array<Record<string, unknown>> | undefined) ??
      []) {
      if (typeof attribute.LogicalName !== "string") {
        continue;
      }

      attributes.set(attribute.LogicalName.toLowerCase(), {
        logicalName: attribute.LogicalName,
        schemaName: typeof attribute.SchemaName === "string" ? attribute.SchemaName : undefined,
        attributeTypeName: menuValue(attribute.AttributeTypeName),
        attributeType:
          typeof attribute.AttributeType === "string" ? attribute.AttributeType : undefined,
        attributeOf:
          typeof attribute.AttributeOf === "string" && attribute.AttributeOf.length > 0
            ? attribute.AttributeOf
            : undefined,
        isCustomAttribute:
          typeof attribute.IsCustomAttribute === "boolean"
            ? attribute.IsCustomAttribute
            : undefined,
        isPrimaryName:
          typeof attribute.IsPrimaryName === "boolean" ? attribute.IsPrimaryName : undefined,
        isManaged: boolValue(attribute.IsManaged),
        isCustomizable: boolValue(attribute.IsCustomizable),
        displayName: firstLabel(attribute.DisplayName),
        description: firstLabel(attribute.Description),
        requiredLevel: menuValue(attribute.RequiredLevel),
        maxLength: typeof attribute.MaxLength === "number" ? attribute.MaxLength : undefined,
        format:
          menuValue(attribute.FormatName) ??
          (typeof attribute.Format === "string" ? attribute.Format : undefined),
        precision: typeof attribute.Precision === "number" ? attribute.Precision : undefined,
        minValue: typeof attribute.MinValue === "number" ? attribute.MinValue : undefined,
        maxValue: typeof attribute.MaxValue === "number" ? attribute.MaxValue : undefined,
        autoNumberFormat:
          typeof attribute.AutoNumberFormat === "string" ? attribute.AutoNumberFormat : undefined,
        defaultValue: attribute.DefaultValue,
      });
    }

    return {
      logicalName: typeof record.LogicalName === "string" ? record.LogicalName : logicalName,
      displayName: firstLabel(record.DisplayName),
      displayCollectionName: firstLabel(record.DisplayCollectionName),
      description: firstLabel(record.Description),
      ownershipType: menuValue(record.OwnershipType),
      isCustomEntity:
        typeof record.IsCustomEntity === "boolean" ? record.IsCustomEntity : undefined,
      isManaged: typeof record.IsManaged === "boolean" ? record.IsManaged : undefined,
      primaryNameAttribute:
        typeof record.PrimaryNameAttribute === "string" ? record.PrimaryNameAttribute : undefined,
      attributes,
    };
  }

  async getEntityByMetadataId(
    metadataId: string,
    detailed = false,
  ): Promise<EntityInfo | undefined> {
    const search = new URLSearchParams({ $select: "LogicalName" });
    const response = await this.request(`/EntityDefinitions(${metadataId})?${search.toString()}`);

    if (response.status === 404) {
      return undefined;
    }

    if (!response.ok) {
      throw new Error(
        `Unable to read table metadata ${metadataId}: ${await getDataverseErrorMessage(response)}`,
      );
    }

    const body = (await response.json()) as Record<string, unknown>;
    const logicalName = typeof body.LogicalName === "string" ? body.LogicalName : undefined;

    if (logicalName == null) {
      return undefined;
    }

    /* Reuse the by-name path for consistent label/attribute mapping. */
    return this.getEntity(logicalName, detailed);
  }

  async getAttributeMetadata(
    entityLogicalName: string,
    attributeLogicalName: string,
    cast: string,
  ): Promise<JsonObject | undefined> {
    const response = await this.request(
      `/EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')/Attributes(LogicalName='${escapeODataString(attributeLogicalName)}')/Microsoft.Dynamics.CRM.${cast}`,
    );

    if (response.status === 404) {
      return undefined;
    }

    if (!response.ok) {
      throw new Error(
        `Unable to read column "${entityLogicalName}.${attributeLogicalName}": ${await getDataverseErrorMessage(response)}`,
      );
    }

    return (await response.json()) as JsonObject;
  }

  async getAttributeDetails(
    entityLogicalName: string,
    attributeLogicalName: string,
    cast: string,
  ): Promise<EntityAttributeInfo | undefined> {
    const metadata = await this.getAttributeMetadata(entityLogicalName, attributeLogicalName, cast);

    if (metadata == null) {
      return undefined;
    }

    return {
      logicalName:
        typeof metadata.LogicalName === "string" ? metadata.LogicalName : attributeLogicalName,
      schemaName: typeof metadata.SchemaName === "string" ? metadata.SchemaName : undefined,
      attributeTypeName: menuValue(metadata.AttributeTypeName),
      attributeType:
        typeof metadata.AttributeType === "string" ? metadata.AttributeType : undefined,
      attributeOf:
        typeof metadata.AttributeOf === "string" && metadata.AttributeOf.length > 0
          ? metadata.AttributeOf
          : undefined,
      isCustomAttribute:
        typeof metadata.IsCustomAttribute === "boolean" ? metadata.IsCustomAttribute : undefined,
      isPrimaryName:
        typeof metadata.IsPrimaryName === "boolean" ? metadata.IsPrimaryName : undefined,
      isManaged: boolValue(metadata.IsManaged),
      isCustomizable: boolValue(metadata.IsCustomizable),
      displayName: firstLabel(metadata.DisplayName),
      description: firstLabel(metadata.Description),
      requiredLevel: menuValue(metadata.RequiredLevel),
      maxLength: typeof metadata.MaxLength === "number" ? metadata.MaxLength : undefined,
      format:
        menuValue(metadata.FormatName) ??
        (typeof metadata.Format === "string" ? metadata.Format : undefined),
      precision: typeof metadata.Precision === "number" ? metadata.Precision : undefined,
      minValue: typeof metadata.MinValue === "number" ? metadata.MinValue : undefined,
      maxValue: typeof metadata.MaxValue === "number" ? metadata.MaxValue : undefined,
      autoNumberFormat:
        typeof metadata.AutoNumberFormat === "string" ? metadata.AutoNumberFormat : undefined,
      defaultValue: metadata.DefaultValue,
    };
  }

  async getChoiceOptions(
    entityLogicalName: string,
    attributeLogicalName: string,
    multiSelect: boolean,
  ): Promise<{
    isGlobal: boolean;
    options: { value: number; label: string; description?: string }[];
  }> {
    const cast = multiSelect ? "MultiSelectPicklistAttributeMetadata" : "PicklistAttributeMetadata";
    const response = await this.request(
      `/EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')/Attributes(LogicalName='${escapeODataString(attributeLogicalName)}')/Microsoft.Dynamics.CRM.${cast}?$expand=OptionSet`,
    );
    if (!response.ok) {
      throw new Error(
        `Unable to read choices for "${entityLogicalName}.${attributeLogicalName}": ${await getDataverseErrorMessage(response)}`,
      );
    }

    const metadata = (await response.json()) as JsonObject;
    const optionSet = metadata.OptionSet as JsonObject | undefined;
    const rawOptions = (optionSet?.Options as Array<JsonObject> | undefined) ?? [];

    return {
      isGlobal: optionSet?.IsGlobal === true,
      options: rawOptions
        .filter((option) => typeof option.Value === "number")
        .map((option) => ({
          value: option.Value as number,
          label: optionLabel(option.Label) ?? String(option.Value),
          description: optionLabel(option.Description),
        })),
    };
  }

  async getLookupInfo(
    entityLogicalName: string,
    attributeLogicalName: string,
  ): Promise<{ targets: string[]; relationshipSchemaName?: string } | undefined> {
    const metadata = await this.getAttributeMetadata(
      entityLogicalName,
      attributeLogicalName,
      "LookupAttributeMetadata",
    );

    if (metadata == null) {
      return undefined;
    }

    const targets = Array.isArray(metadata.Targets)
      ? metadata.Targets.filter((target): target is string => typeof target === "string")
      : [];
    const search = new URLSearchParams({
      $select: "SchemaName,ReferencedEntity,ReferencingAttribute",
      $filter: `ReferencingAttribute eq '${escapeODataString(attributeLogicalName)}'`,
      $top: "1",
    });
    const relationships = await this.requestJson<{
      value?: Array<{
        SchemaName?: string;
        ReferencedEntity?: string;
        ReferencingAttribute?: string;
      }>;
    }>(
      `/EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')/ManyToOneRelationships?${search.toString()}`,
    );
    const relationship = relationships.value?.[0];

    return {
      targets,
      relationshipSchemaName:
        typeof relationship?.SchemaName === "string" ? relationship.SchemaName : undefined,
    };
  }

  async updateAttribute(
    entityLogicalName: string,
    attributeLogicalName: string,
    definition: JsonObject,
    mergeLabels = true,
  ): Promise<void> {
    await this.requestVoid(
      `/EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')/Attributes(LogicalName='${escapeODataString(attributeLogicalName)}')`,
      {
        method: "PUT",
        headers: this.headers({
          "If-Match": "*",
          "MSCRM.MergeLabels": mergeLabels ? "true" : "false",
        }),
        body: JSON.stringify(definition),
      },
    );
  }

  async createAttribute(entityLogicalName: string, definition: JsonObject): Promise<void> {
    await this.requestVoid(
      `/EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')/Attributes`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(definition),
      },
    );
  }

  async createEntity(definition: JsonObject): Promise<void> {
    await this.requestVoid("/EntityDefinitions", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(definition),
    });
  }

  async createRelationship(definition: JsonObject): Promise<void> {
    await this.requestVoid("/RelationshipDefinitions", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(definition),
    });
  }

  async insertOptionValue(input: {
    entityLogicalName: string;
    attributeLogicalName: string;
    value?: number;
    label: string;
    description?: string;
    languageCode?: number;
  }): Promise<number | undefined> {
    const body = await this.requestJson<{ NewOptionValue?: number }>("/InsertOptionValue", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        EntityLogicalName: input.entityLogicalName,
        AttributeLogicalName: input.attributeLogicalName,
        ...(input.value == null ? {} : { Value: input.value }),
        Label: labelPayload(input.label, input.languageCode ?? 1033),
        ...(input.description == null
          ? {}
          : { Description: labelPayload(input.description, input.languageCode ?? 1033) }),
      }),
    });

    return body.NewOptionValue;
  }

  async updateOptionValue(input: {
    entityLogicalName: string;
    attributeLogicalName: string;
    value: number;
    label: string;
    description?: string;
    mergeLabels?: boolean;
    languageCode?: number;
  }): Promise<void> {
    await this.requestVoid("/UpdateOptionValue", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        EntityLogicalName: input.entityLogicalName,
        AttributeLogicalName: input.attributeLogicalName,
        Value: input.value,
        Label: labelPayload(input.label, input.languageCode ?? 1033),
        ...(input.description == null
          ? {}
          : { Description: labelPayload(input.description, input.languageCode ?? 1033) }),
        MergeLabels: input.mergeLabels ?? true,
      }),
    });
  }

  async deleteOptionValue(input: {
    entityLogicalName: string;
    attributeLogicalName: string;
    value: number;
  }): Promise<void> {
    await this.requestVoid("/DeleteOptionValue", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        EntityLogicalName: input.entityLogicalName,
        AttributeLogicalName: input.attributeLogicalName,
        Value: input.value,
      }),
    });
  }

  async orderOption(input: {
    entityLogicalName: string;
    attributeLogicalName: string;
    values: number[];
  }): Promise<void> {
    await this.requestVoid("/OrderOption", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        EntityLogicalName: input.entityLogicalName,
        AttributeLogicalName: input.attributeLogicalName,
        Values: input.values,
      }),
    });
  }

  async publishEntities(logicalNames: string[]): Promise<void> {
    const entities = [...new Set(logicalNames.filter((name) => name.length > 0))];

    if (entities.length === 0) {
      return;
    }

    const parameterXml =
      "<importexportxml><entities>" +
      entities.map((name) => `<entity>${name}</entity>`).join("") +
      "</entities></importexportxml>";

    await this.requestVoid(
      "/PublishXml",
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ ParameterXml: parameterXml }),
      },
      { timeoutMs: PUBLISH_TIMEOUT_MS, retryTimeouts: false },
    );
  }
}

function labelPayload(text: string, languageCode: number): JsonObject {
  return {
    "@odata.type": "Microsoft.Dynamics.CRM.Label",
    LocalizedLabels: [
      {
        "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
        Label: text,
        LanguageCode: languageCode,
        IsManaged: false,
      },
    ],
  };
}

function depthFromMaskValue(value: number | undefined): PrivilegeDepth | undefined {
  switch (value) {
    case 1:
      return "Basic";
    case 2:
      return "Local";
    case 4:
      return "Deep";
    case 8:
      return "Global";
    default:
      return undefined;
  }
}
