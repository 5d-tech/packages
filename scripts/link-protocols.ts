// Points vendor/protocols at a checkout of the protocols repository, which the
// tests read the conformance vectors from. It is a link, not a copy: PROTOCOLS
// if set, otherwise ../protocols, where meta and CI put it. `bun install` runs
// this; run it again after moving the checkout.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const link = join(root, "vendor", "protocols");
const target = resolve(root, process.env.PROTOCOLS ?? "../protocols");

export function linkProtocols(): string {
  if (!existsSync(join(target, "portal", "specs"))) {
    return `no protocols checkout at ${target}: clone https://github.com/5d-tech/protocols beside this repository, or set PROTOCOLS. The tests need it.`;
  }
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink()) {
    return `${link} is a folder (the old submodule?), so it was left alone. Delete it to use ${target}.`;
  }
  const want = relative(join(root, "vendor"), target);
  if (stat && readlinkSync(link) === want) return `vendor/protocols -> ${want}`;
  if (stat) unlinkSync(link);
  mkdirSync(join(root, "vendor"), { recursive: true });
  symlinkSync(want, link);
  return `vendor/protocols -> ${want}`;
}

if (import.meta.main) console.log(linkProtocols());
