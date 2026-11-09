import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import solidPlugin from "@opentui/solid/bun-plugin";
import corePkg from "../node_modules/@opentui/core/package.json";

const targetArg =
  process.argv
    .slice(2)
    .find((arg) => arg.startsWith("--target="))
    ?.slice("--target=".length) ??
  (process.argv.includes("--target")
    ? process.argv[process.argv.indexOf("--target") + 1]
    : undefined);

const target = (
  targetArg ? (targetArg.startsWith("bun-") ? targetArg : `bun-${targetArg}`) : undefined
) as Bun.Build.CompileTarget | undefined;

const hostSuffix = `${process.platform}-${process.arch}`;
const targetSuffix = target
  ? target.replace(/^bun-/, "").replace(/^windows-/, "win32-")
  : hostSuffix;
const nativePkg = `@opentui/core-${targetSuffix}`;
const allNativePkgs = Object.keys(corePkg.optionalDependencies);

if (!allNativePkgs.includes(nativePkg)) {
  console.error(`Unsupported build target: ${targetArg ?? hostSuffix} (missing ${nativePkg})`);
  process.exit(1);
}

const nativePkgDir = join("node_modules", nativePkg);
if (!existsSync(nativePkgDir)) {
  console.log(`Installing ${nativePkg}@${corePkg.version}...`);
  const tempDir = mkdtempSync(join(tmpdir(), "lgnh-opentui-"));
  try {
    const res = Bun.spawnSync(
      [
        "bun",
        "install",
        "--no-save",
        "--os=*",
        "--cpu=*",
        "--libc=*",
        `${nativePkg}@${corePkg.version}`,
      ],
      { cwd: tempDir, stdio: ["ignore", "inherit", "inherit"] },
    );
    if (res.exitCode !== 0) process.exit(res.exitCode);
    cpSync(join(tempDir, "node_modules", nativePkg), nativePkgDir, { recursive: true });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const result = await Bun.build({
  entrypoints: ["bin/lgnh-cli.ts"],
  target: "bun",
  minify: true,
  plugins: [solidPlugin],
  // The launcher only loads the Solid runtime transform in source mode; keep it (and Babel) out of
  // the executable, where JSX is already transformed here. Also exclude other OS/arch native bundles.
  external: ["@opentui/solid/bun-plugin", ...allNativePkgs.filter((pkg) => pkg !== nativePkg)],
  // Standalone runs must not depend on whatever bunfig.toml sits in the invocation directory.
  compile: { outfile: "dist/lgnh", autoloadBunfig: false, ...(target ? { target } : {}) },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

console.log(`Built dist/lgnh (${target ?? `bun-${hostSuffix}`})`);
