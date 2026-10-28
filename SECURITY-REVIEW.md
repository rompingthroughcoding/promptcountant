# Promptcountant Security Review

**Reviewed:** 2026-10-28
**Extension:** `smaglio81.promptcountant`
**Reviewed release:** `0.2.0`
**Source tag checkout:** `v0.2.0`, commit `3780bfe542417a1c8fc62e1acb97b3d65b23b8ce`

## Summary

The static review found one **MEDIUM** supply-chain weakness in the Marketplace publishing workflow. It did not find evidence that the extension sends Copilot prompts or chat contents to the publisher. It does make an outbound request to GitHub for public model-pricing data, and it reads Copilot session files across VS Code workspaces and stores message text in its local database.

This is a static review, not a guarantee of safety. The extension was not installed or executed, and no runtime network capture was performed.

## Findings

| Severity | Location | Finding | Confidence |
|---|---|---|---:|
| MEDIUM | [`.github/workflows/publish.yml`](.github/workflows/publish.yml#L74-L76) | The release workflow invokes `HaaLeo/publish-vscode-extension@v2` using a mutable tag and supplies it the Marketplace publishing secret. If the action or tag is compromised or retargeted, code in the publishing job could access the token and publish a malicious release. This is a release-pipeline exposure, not evidence that release `0.2.0` is compromised. Pin the action to a reviewed immutable commit SHA. | 9/10 |

No confirmed exploitable vulnerability in the reviewed extension runtime was established. This does not mean that all dependencies, runtime behaviors, or future releases are vulnerability-free.

## Network behavior

The reviewed code fetches the public Copilot model-pricing YAML from:

`https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/models-and-pricing.yml`

See [`src/pricing/PricingService.ts`](src/pricing/PricingService.ts#L6-L8) and the request at [line 97](src/pricing/PricingService.ts#L97). The request uses HTTPS, has no application-supplied request body or authentication token, and is guarded by a 24-hour cache and a timeout. It does not include prompt text, workspace names, or session data in the request. The remote service still receives ordinary connection metadata such as the requester’s public IP address. A bundled price fallback is used if fetching fails.

The code review identified no other first-party network implementation. A static search cannot prove the absence of all runtime network activity; no packet capture or dynamic instrumentation was performed.

## Local data access and storage

- The extension activates after VS Code startup ([`package.json`](package.json#L22-L23)).
- It discovers Copilot chat workspaces in the current VS Code instance and existing sibling stable/Insiders installations. See [`src/utils/pathUtils.ts`](src/utils/pathUtils.ts#L89-L119).
- It reads Copilot chat-session files and associated debug telemetry when available. See [`src/providers/copilot/chatSessionsParser.ts`](src/providers/copilot/chatSessionsParser.ts#L394-L402).
- It creates `promptcountant.db` under VS Code’s extension global-storage directory ([`src/extension.ts`](src/extension.ts#L23-L33)). The schema includes workspace paths, session metadata, token/cost data, and a `message_text` column ([`src/storage/schema.ts`](src/storage/schema.ts#L4-L33)).

This is a meaningful privacy and trust consideration: another installed extension can read and persist potentially confidential Copilot conversation content locally. The review found no evidence that the content is uploaded by this extension.

## Dependencies and injection review

The package inspection reported runtime dependencies `js-yaml` 4.1.1, `sql.js` 1.14.1, and `argparse` 2.0.1. The inspected SQL inputs use bound parameters; rendered message previews are HTML-escaped. No exploitable injection path was established. The dependency review was not a comprehensive audit of every development or transitive dependency, and advisory status may change.

## Artifact and source limitations

The independent package inspection reported that the Marketplace VSIX and GitHub release VSIX matched byte-for-byte, with SHA-256:

`278f85ed32bed811f47628d60d5af967f854bdeba5cf0e361d7938a4b8e3c262`

However, source-to-binary reproducibility was not proven. The independent package inspection identified source commit `a1e9de886e6dcb693f805be337ac23d790a5230c`, while a fresh checkout of the `v0.2.0` source tag during preparation of this report resolved to `3780bfe542417a1c8fc62e1acb97b3d65b23b8ce`. This discrepancy is unresolved; treat the correspondence between the inspected package and source as partial rather than fully reproducible.

Package acquisition and static inspection were performed without installing or executing the extension, installing its dependencies, or building it. The user-provided vscan.dev analysis was not consulted for this review.
