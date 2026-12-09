import { writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { render, type AuditReport } from "../../src/index.ts";
import { primaryReport } from "../report/primary.ts";
import { capture, completeSnapshot, fakeCollector, tempDir } from "./harness.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const ENV = { env: { NIGHTWELL_DATABASE_URL: "postgresql://stand-in/db" } };
const WARNING =
  "nightwell: warning: TLS certificate verification is off; the connection can be intercepted.\n";

const PEM = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";

function caFile(text = PEM): string {
  const path = join(tempDir(), "ca.pem");
  writeFileSync(path, text);
  return path;
}

describe("--ssl-ca", () => {
  test("passes the file's text to the collector, for audit and snapshot", async () => {
    const path = caFile();
    for (const argv of [["audit"], ["snapshot", "--out", join(tempDir(), "s.json")]]) {
      const { calls, api } = fakeCollector();
      const result = await capture([...argv, "--ssl-ca", path], { ...ENV, api });
      expect(result.code).toBe(EXIT_OK);
      expect(calls[0]?.tls).toEqual({ ca: PEM });
    }
  });

  test("a missing file is a configuration error that names no content", async () => {
    const { calls, api } = fakeCollector();
    const result = await capture(["audit", "--ssl-ca", join(tempDir(), "none.pem")], {
      ...ENV,
      api,
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(calls).toHaveLength(0);
  });

  test("a file without a PEM certificate is refused, echoing neither its path nor its text", async () => {
    const path = caFile("SECRET-CONTENT");
    const { calls, api } = fakeCollector();
    const result = await capture(["audit", "--ssl-ca", path], { ...ENV, api });
    expect(result.code).toBe(EXIT_USAGE);
    expect(calls).toHaveLength(0);
    expect(result.err).toContain("holds no PEM certificate");
    expect(result.err).not.toContain("SECRET-CONTENT");
    expect(result.err).not.toContain(path);
  });
});

describe("--tls-no-verify", () => {
  test("passes verify false and warns on standard error", async () => {
    const { calls, api } = fakeCollector();
    const result = await capture(["audit", "--tls-no-verify"], { ...ENV, api });
    expect(result.code).toBe(EXIT_OK);
    expect(calls[0]?.tls).toEqual({ verify: false });
    expect(result.err).toContain(WARNING);
  });

  test("the warning survives --quiet", async () => {
    const { api } = fakeCollector();
    const result = await capture(["audit", "--tls-no-verify", "--quiet"], { ...ENV, api });
    expect(result.err).toBe(WARNING);
  });

  test("a platform host is refused with no warning and no connection", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    const result = await capture(["audit", "--tls-no-verify"], {
      env: { NIGHTWELL_DATABASE_URL: "postgresql://postgres@db.abc.supabase.co:5432/postgres" },
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("cannot be turned off");
    expect(result.err).not.toContain("warning");
    expect(connect).not.toHaveBeenCalled();
  });

  test("a connection without TLS is refused with no warning and no connection", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    const result = await capture(["audit", "--tls-no-verify"], {
      env: { NIGHTWELL_DATABASE_URL: "postgresql://postgres@127.0.0.1:1/postgres" },
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("does not use TLS");
    expect(result.err).not.toContain("warning");
    expect(connect).not.toHaveBeenCalled();
  });

  test("both flags together pass both", async () => {
    const { calls, api } = fakeCollector();
    await capture(["audit", "--tls-no-verify", "--ssl-ca", caFile()], { ...ENV, api });
    expect(calls[0]?.tls).toEqual({ ca: PEM, verify: false });
  });

  test("without the flags no tls option is passed and no warning is printed", async () => {
    const { calls, api } = fakeCollector();
    const result = await capture(["audit"], { ...ENV, api });
    expect(calls[0]).not.toHaveProperty("tls");
    expect(result.err).not.toContain("warning");
  });
});

describe("usage errors", () => {
  test.each([
    [["audit", "--snapshot", "f", "--ssl-ca", "x"]],
    [["audit", "--snapshot", "f", "--tls-no-verify"]],
    [["render", "report.json", "--ssl-ca", "x"]],
    [["render", "report.json", "--tls-no-verify"]],
  ])("%j", async (argv) => {
    const result = await capture(argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).not.toContain("warning");
  });

  test("both flags are in the help of audit and snapshot only", async () => {
    for (const command of ["audit", "snapshot"]) {
      const help = (await capture([command, "--help"])).out;
      expect(help).toContain("--ssl-ca <file>");
      expect(help).toContain("--tls-no-verify");
    }
    expect((await capture(["render", "--help"])).out).not.toContain("--tls-no-verify");
  });
});

describe("the report", () => {
  const withTls = (tls: AuditReport["tls"]): AuditReport => ({ ...primaryReport(), tls });

  test("the terminal form warns only when verification was off", () => {
    const line = "TLS certificate verification was turned off for this scan.";
    expect(render(withTls("unverified"), "terminal")).toContain(line);
    expect(render(withTls("verified"), "terminal")).not.toContain(line);
    expect(render(withTls("none"), "terminal")).not.toContain(line);
  });

  test("the JSON form carries the state", () => {
    expect(JSON.parse(render(withTls("unverified"), "json"))).toMatchObject({ tls: "unverified" });
  });

  test("the audit copies the snapshot's state into the report", async () => {
    const snapshot = completeSnapshot();
    snapshot.header.tls = "unverified";
    const { api } = fakeCollector(snapshot);
    const result = await capture(["audit", "--format", "json", "--tls-no-verify"], { ...ENV, api });
    expect(JSON.parse(result.out)).toMatchObject({ tls: "unverified" });
  });
});
