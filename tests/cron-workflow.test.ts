import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/** Runs the real script from the workflow, with a stand-in for curl that records how it was called. */
const workflow = readFileSync(fileURLToPath(new URL("../.github/workflows/cron.yml", import.meta.url)), "utf8").replaceAll("\r\n", "\n");
const script = workflow.split("        run: |\n")[1].replace(/^ {10}/gm, "");
const secret = "s3cret-value-0123456789-abcdefghij";

const gitBash = "C:/Program Files/Git/bin/bash.exe";
const bash = process.platform === "win32" ? gitBash : "bash";
const dir = mkdtempSync(join(tmpdir(), "gatepass-cron-"));
const inDir = (name: string) => join(dir, name).replaceAll("\\", "/");

it("runs every 30 minutes, which the free database hours are planned for", () => {
  const minutes = /- cron: "([\d,]+) \* \* \* \*"/.exec(workflow)![1].split(",").map(Number);
  expect(minutes).toHaveLength(2);
  expect(minutes[1] - minutes[0]).toBe(30);
});

beforeEach(() => {
  for (const name of ["args", "stdin"]) rmSync(join(dir, name), { force: true });
  // A function wins over the real program wherever that is on the PATH.
  const fake = `curl() {
  printf '%s\\n' "$@" > "${inDir("args")}"
  cat > "${inDir("stdin")}"
  while [[ $# -gt 0 ]]; do if [[ "$1" == --output ]]; then printf '%s' "$FAKE_BODY" > "$2"; fi; shift; done
  printf '%s' "$FAKE_STATUS"
  return "$FAKE_EXIT"
}
`;
  writeFileSync(join(dir, "script.sh"), fake + script);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(env: Record<string, string | undefined>) {
  const result = spawnSync(bash, [inDir("script.sh")], {
    env: { ...process.env, APP_URL: "https://gatepass.test", CRON_SECRET: secret, FAKE_STATUS: "200", FAKE_BODY: '{"jobs":{"done":0,"failed":0}}', FAKE_EXIT: "0", ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  const called = existsSync(join(dir, "args"));
  return { code: result.status, output: result.stdout + result.stderr, args: called ? readFileSync(join(dir, "args"), "utf8").trim().split("\n") : null };
}

describe.skipIf(process.platform === "win32" && !existsSync(gitBash))("the scheduled GitHub workflow", () => {
  it("posts to the tick with the secret kept off the command line and out of the log", () => {
    const { code, output, args } = run({ APP_URL: "https://gatepass.test/" });
    expect(output).toBe("Tick done.\n");
    expect(code).toBe(0);
    expect(args!.at(-1)).toBe("https://gatepass.test/api/cron/tick");
    expect(args!.join(" ")).toContain("--request POST --proto =https --max-redirs 0");
    expect(args!.join(" ")).not.toMatch(/--location|-L\b/);
    expect(args!.join(" ")).not.toContain(secret);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toBe(`header = "Authorization: Bearer ${secret}"\n`);
  });

  it.each([{ APP_URL: "" }, { CRON_SECRET: "" }])("skips without failing when a setting is missing: %j", (env) => {
    const { code, output, args } = run(env);
    expect(code).toBe(0);
    expect(output).toContain("Skipped");
    expect(args).toBeNull();
  });

  it.each([
    { APP_URL: "http://gatepass.test" },
    { APP_URL: "https://user@evil.test" },
    { APP_URL: "https://gatepass.test/path" },
    { APP_URL: "https://gatepass.test\nhttps://evil.test" },
    { CRON_SECRET: "too-short" },
    { CRON_SECRET: `${secret}"\nurl = "https://evil.test` },
  ])("sends nothing when a setting is unsafe: %j", (env) => {
    const { code, args } = run(env);
    expect(code).toBe(1);
    expect(args).toBeNull();
  });

  it.each([{ FAKE_STATUS: "401" }, { FAKE_STATUS: "302" }, { FAKE_STATUS: "000", FAKE_EXIT: "28" }, { FAKE_BODY: '{"jobs":"failed"}' }])(
    "fails the run, without the secret or the answer, on %j",
    (env) => {
      const { code, output, args } = run(env);
      expect(args).not.toBeNull();
      expect(code).toBe(1);
      expect(output).toContain("::error::");
      expect(output).not.toContain(secret);
      expect(output).not.toContain("{");
    },
  );

  it("has no repository access and uses no third-party action", () => {
    expect(workflow).toContain("\npermissions: {}\n");
    expect(workflow).not.toContain("uses:");
    expect(workflow).not.toMatch(/pull_request|\n {2}push:/);
  });
});
