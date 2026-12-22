# Independent License and Supply-Chain Review — cairn-render

## Final assessment

**The adapter is eligible for human review as an opt-in plugin, not as a bundled ZeroChrome distribution.** The local POC, tests, and supply-chain remediation are complete. This is an engineering assessment, not a legal opinion.

## ZeroChrome license

The ZeroChrome license is a custom MIT-derived source-available license with a No-Anthropic / No-Claude restriction. It is not an OSI-approved standard MIT license.

Consequences:

- Do not bundle ZeroChrome code, weights, binaries, or a preconfigured default engine into a general multi-model product.
- Do not use it in, by, or for the benefit of Claude models or products.
- Kimi/Cairn's current evaluation does not conflict with the restriction, but a product that supports Claude cannot treat ZeroChrome as a default or bundled renderer.
- An adapter that merely invokes a user-supplied executable is a separate engineering artifact and does not itself grant any right to distribute ZeroChrome.

## Remotion license

Remotion's current license allows individuals, for-profit organizations with up to three employees, non-profit organizations, and non-commercial evaluators to use it commercially for creating videos and images. Larger for-profit organizations need a Company License.

Therefore:

- The default Remotion path also requires an eligibility check; it is not a blanket commercial-free alternative.
- Distribution to users must preserve Remotion's license and eligibility terms.

## Adapter distribution decision

The adapter may be considered for human review because it:

- contains no ZeroChrome code, weights, binaries, or model artifacts;
- defaults to `engine=remotion` and requires explicit `engine=zerochrome` opt-in plus an explicit license acknowledgment;
- records the actual engine and fallback reason;
- does not claim bit-parity;
- supports external engine paths instead of embedding an engine.

A bundled ZeroChrome release remains **not approved** for a general multi-model default chain.

## npm vulnerability and remediation

The initial audit found one high-severity issue in the direct `zod@3.25.76` dependency: memory exhaustion when validating oversized arrays, sets, and maps with size limits (GHSA-mrhx-c7xc-m3w5).

Actions completed:

- Upgraded the direct dependency to `zod@4.6.7`.
- Confirmed Remotion's nested Zod dependencies were already 4.6.7.
- `npm audit` now reports **0 vulnerabilities**.
- Registry signature check passed for 253 packages, with 68 verified attestations.
- Parity: **129/129 passed**.
- Preview: **71/71 passed**.
- macOS export checks: **13/13 passed**.

The parity report's whitelist was updated only for the explicitly installed official comparison packages `@remotion/cli` and `@remotion/layout-utils`; it does not suppress unrelated version drift.

## Required release conditions

1. Keep ZeroChrome opt-in and external to the package.
2. Never bundle ZeroChrome code, weights, binaries, or model artifacts in a general multi-model default distribution.
3. Require an explicit `CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK=1` acknowledgment before every ZeroChrome render, and never set it automatically.
4. Preserve license texts and document Remotion's organization-size eligibility.
5. Pin commits and lockfiles, and rerun this audit on every engine or dependency update.
6. Do not publish the adapter to the main repository without human license review of these conditions.

## Final verdict

- Local POC: **PASS**
- npm vulnerability remediation: **PASS**
- Adapter-only staging distribution for human review: **CONDITIONAL PASS**
- Bundled ZeroChrome default distribution: **BLOCKED**
- Main-repository merge: **requires explicit human approval, not automatic release**
