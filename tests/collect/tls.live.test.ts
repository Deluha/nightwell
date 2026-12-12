// Live, but needs no fixture: NIGHTWELL_LIVE=1 lets the driver open a loopback socket. A throwaway
// certificate authority and server certificate are made with openssl at test time, and a minimal
// local server answers PostgreSQL's SSLRequest, speaks TLS with that certificate and then accepts
// the startup. This is the driver's half of checking a certificate chain; no hosted database is used.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { openSession } from "../../src/collect/connection.ts";
import { ConnectionError } from "../../src/model/errors.ts";

const LIVE = process.env["NIGHTWELL_LIVE"] === "1";
const haveOpenssl = spawnSync("openssl", ["version"]).status === 0;
const runnable = LIVE && haveOpenssl;

const SSL_REQUEST_CODE = 80877103;
const AUTHENTICATION_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
const READY_FOR_QUERY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

let dir = "";
let caPem = "";
let server: net.Server;
let port = 0;
let handshakes = 0;

function openssl(...args: string[]): void {
  execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
}

/** Answers the SSLRequest with S, speaks TLS, then lets the startup through. */
function accept(socket: Socket, key: string, cert: string): void {
  socket.once("data", (request: Buffer) => {
    if (request.length !== 8 || request.readInt32BE(4) !== SSL_REQUEST_CODE) {
      socket.destroy();
      return;
    }
    socket.write("S");
    const secure = new tls.TLSSocket(socket, { isServer: true, key, cert });
    secure.on("error", () => undefined);
    secure.once("secure", () => {
      handshakes++;
    });
    secure.once("data", () => {
      secure.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
    });
  });
  socket.on("error", () => undefined);
}

beforeAll(() => {
  if (!runnable) return;
  dir = mkdtempSync(join(tmpdir(), "nightwell-tls-"));
  openssl(
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-days",
    "1",
    "-subj",
    "/CN=nightwell-test-ca",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign",
  );
  openssl(
    "req",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    "server.key",
    "-out",
    "server.csr",
    "-subj",
    "/CN=localhost",
  );
  writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n");
  openssl(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "server.pem",
    "-days",
    "1",
    "-extfile",
    "ext.cnf",
  );
  caPem = readFileSync(join(dir, "ca.pem"), "utf8");
  const key = readFileSync(join(dir, "server.key"), "utf8");
  // The chain the server presents is its own certificate only: the CA is not sent.
  const cert = readFileSync(join(dir, "server.pem"), "utf8");
  server = net.createServer((socket) => {
    accept(socket, key, cert);
  });
  return new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
});

afterAll(() => {
  server.close();
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

const url = (): string => `postgresql://u:pw@localhost:${String(port)}/d?sslmode=require`;

describe.skipIf(!runnable)("the driver checks the certificate chain", () => {
  test("sslmode=require without the CA fails as certificate-chain, before any startup", async () => {
    const before = handshakes;
    const error: unknown = await openSession(url()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as ConnectionError).failure).toBe("certificate-chain");
    expect(handshakes).toBe(before);
  });

  test("with the CA the handshake succeeds and the scan is verified", async () => {
    const before = handshakes;
    const session = await openSession(url(), { tls: { ca: caPem } });
    expect(session.tls).toBe("verified");
    await session.close();
    expect(handshakes).toBe(before + 1);
  });

  test("with verification off the handshake succeeds and the scan is unverified", async () => {
    const before = handshakes;
    const session = await openSession(url(), { tls: { verify: false } });
    expect(session.tls).toBe("unverified");
    await session.close();
    expect(handshakes).toBe(before + 1);
  });

  test("a CA that did not sign the certificate is still refused", async () => {
    const other = join(dir, "other.pem");
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "other.key",
      "-out",
      other,
      "-days",
      "1",
      "-subj",
      "/CN=another-ca",
    );
    const error: unknown = await openSession(url(), {
      tls: { ca: readFileSync(other, "utf8") },
    }).catch((caught: unknown) => caught);
    expect((error as ConnectionError).failure).toBe("certificate-chain");
  });
});
