// Pi resolves the peer packages from its own install, and Pi replaces that install on every self-update,
// which leaves hand-made links pointing at a deleted release directory. Recreate them against the newest one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const releases = path.join(process.env.PI_MANAGED_INSTALL_ROOT ?? path.join(os.homedir(), ".pi", "agent", "install"), "releases");
const packages = process.env.PI_LINK_PACKAGES?.split(",").filter(Boolean) ?? ["pi-ai", "pi-coding-agent"];

function newestRelease() {
  const versions = fs.readdirSync(releases, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => a.split(".").map(Number) < b.split(".").map(Number) ? 1 : -1);
  if (!versions.length) throw new Error(`No Pi release found under ${releases}`);
  return versions[0];
}

const version = newestRelease();
const target = path.join(releases, version, "node_modules", "@earendil-works");
const linkRoot = path.join(process.cwd(), "node_modules", "@earendil-works");
fs.mkdirSync(linkRoot, { recursive: true });

for (const name of packages) {
  const source = path.join(target, name);
  if (!fs.existsSync(path.join(source, "package.json"))) throw new Error(`${name} is not installed under ${target}`);
  const link = path.join(linkRoot, name);
  fs.rmSync(link, { recursive: true, force: true });
  // "junction" on Windows avoids the developer-mode requirement that symlinks have there.
  fs.symlinkSync(source, link, process.platform === "win32" ? "junction" : "dir");
  const installed = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8")).version;
  console.log(`${name} -> ${source} (${installed})`);
}
