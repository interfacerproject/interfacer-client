import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceClient } from "../resources/ResourceClient";
import { GraphQLClient } from "../graphql/GraphQLClient";
import { GraphQLRequestError } from "../graphql/errors";
import { createConfig } from "../config/config";
import { createMemoryStorage } from "../config/storage";
import { ProjectType } from "../types/entities";

const instanceVariables = {
  specs: {
    specCurrency: { id: "spec-currency", name: "currency" },
    specProjectDesign: { id: "spec-design", name: "design" },
    specProjectProduct: { id: "spec-product", name: "product" },
    specProjectService: { id: "spec-service", name: "service" },
  },
  units: { unitOne: { id: "unit-one" } },
};

let request: ReturnType<typeof vi.spyOn>, resources: ResourceClient;
const calls = (needle: string) => request.mock.calls.filter(c => String(c[0]).includes(needle));

beforeEach(() => {
  const config = createConfig({ zenflowsUrl: "https://sandbox.example.invalid/api" });
  const storage = createMemoryStorage();
  storage.setItem("authId", "me");
  const graphql = new GraphQLClient(config, storage, true);
  request = vi.spyOn(graphql, "request").mockImplementation(async (query: unknown) => {
    const q = String(query);
    if (q.includes("instanceVariables")) return { data: { instanceVariables } };
    if (q.includes("createProcess")) return { data: { createProcess: { process: { id: "process" } } } };
    if (q.includes("AddResourceUnits"))
      return {
        data: {
          createEconomicEvent: {
            economicEvent: {
              id: "event",
              resourceInventoriedAs: { id: "resource", onhandQuantity: { hasNumericalValue: "5" } },
            },
          },
        },
      };
    return {
      data: {
        createEconomicEvent: { economicEvent: { id: "event", resourceInventoriedAs: { id: "resource", name: "Lamp" } } },
      },
    };
  });
  resources = new ResourceClient(config, storage, graphql);
});

describe("createProject quantity", () => {
  it("produces one unit when no quantity is given", async () => {
    await resources.createProject({ projectType: ProjectType.PRODUCT, name: "Lamp", processId: "p" });
    const [[, vars]] = calls("CreateProject");
    expect(vars).toMatchObject({ quantity: 1, oneUnit: "unit-one" });
  });

  it("produces the units the owner holds", async () => {
    await resources.createProject({ projectType: ProjectType.PRODUCT, name: "Lamp", processId: "p", quantity: 12 });
    const [[query, vars]] = calls("CreateProject");
    expect(String(query)).toContain("hasNumericalValue: $quantity");
    expect(vars).toMatchObject({ quantity: 12 });
  });

  it.each([0, -1, 1.5, NaN, Infinity, "3"])("refuses quantity %s before any request", async quantity => {
    await expect(
      resources.createProject({
        projectType: ProjectType.PRODUCT,
        name: "Lamp",
        processId: "p",
        quantity: quantity as number,
      })
    ).rejects.toThrow(/quantity/);
    expect(calls("CreateProject")).toHaveLength(0);
  });
});

describe("addUnits", () => {
  it("produces N more units of the resource, output of a new process", async () => {
    const result = await resources.addUnits("resource", 4);
    expect(calls("createProcess")).toHaveLength(1);
    const [[query, vars]] = calls("AddResourceUnits");
    expect(String(query)).toContain('action: "produce"');
    expect(String(query)).toContain("resourceInventoriedAs: $resource");
    expect(vars).toMatchObject({
      agent: "me",
      process: "process",
      resource: "resource",
      quantity: 4,
      unit: "unit-one",
    });
    expect(result).toEqual({ eventId: "event", onhand: 5 });
  });

  it.each([0, -2, 2.5, NaN, "4"])("refuses %s units before any request", async units => {
    await expect(resources.addUnits("resource", units as number)).rejects.toThrow(/units/);
    expect(request).not.toHaveBeenCalled();
  });

  it("surfaces Zenflows errors", async () => {
    request.mockImplementation(async (query: unknown) => {
      const q = String(query);
      if (q.includes("instanceVariables")) return { data: { instanceVariables } };
      if (q.includes("createProcess")) return { data: { createProcess: { process: { id: "process" } } } };
      return { data: null, errors: [{ message: "you don't have ownership over this resource" }] };
    });
    await expect(resources.addUnits("resource", 2)).rejects.toBeInstanceOf(GraphQLRequestError);
  });
});
