import { randomBytes } from "node:crypto"

/**
 * What a library fetch the program worked out carries in its permission request's metadata: an index's API, a DOI's
 * resolution, the PDF a landing page links to, a redirect, never a URL a model typed. An unattended run allows these
 * (unattended.ts). The token is made fresh in each process, so neither a model nor a plugin that did not import it can
 * claim the gate.
 */
export const GATE = { gate: `library:${randomBytes(12).toString("hex")}` } as const
