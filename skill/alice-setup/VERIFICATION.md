# Runtime verification and evidence

Use this while agreeing the runtime topic and when checking approved changes. Discussion remains
read-only; starting a service, creating fixtures, installing tools or running commands that write files
belongs to the final approved scope. After approval, execute the agreed checks without repeatedly
asking for generic permission; actual runtime restrictions still apply.

## Agree one flow

Record a small feature map entry rather than documenting the whole product:

| Field | Required information |
|---|---|
| Capability | User-facing behavior and entrypoint |
| Preconditions | Runtime/services, synthetic input/account, cwd and environment variable names |
| Actions | Concrete browser, API or CLI operations |
| Expected result | Observable assertion including persistence/denial/recovery if relevant |
| Driver | Existing tool/fixture/command to reuse |
| Evidence | Assertion output and relevant screenshot/video/trace/log location |

A screenshot can explain appearance but cannot alone prove persistence, authorization or an API result.
Choose proof for the claim. Prefer accessible names for UI actions and explicit outputs/exit codes for
CLIs. Reuse a stable project driver instead of rewriting ad hoc interactions for each task.

## Execute only the selected scope

1. Re-read current target/fixture state. Use isolated synthetic data, not production accounts or stores.
2. Prepare only approved tools/data/services; record exact commands and working directories.
3. Run focused static/tests and, when runtime setup is approved, at least one agreed real flow.
4. Assert the expected result, retain proof, and report actual results. Do not substitute generated
   test source or a green build for an executed flow.
5. Stop only the local services this run started when finished; do not terminate pre-existing services.

Keep generated configs/tests runnable from the project with its declared dependencies. No reference
to the installed skill path, private personal config or temporary author workspace may be needed.

## Failure and unavailable runtime

If a command fails, record its non-secret error, changed files, dependent operations not run and the
next concrete step. Distinguish pre-existing failures from new regressions; do not suppress them.
Retries that fit the approved scope need no new generic confirmation; materially changed work does.

For an empty repo or missing services/credentials, do not invent a product feature, fake a flow or read
credentials. State what cannot be verified and what prerequisite is missing. A guide-only or narrower
selection does not require running unapproved checks to count as delivered.

## Evidence and reruns

Retain command, cwd, candidate revision/dirty state, assertion output and artifact path where available.
Redact secret values and avoid raw credential-bearing logs. Report passed, failed and unrun separately.
Before reusing prior evidence, compare relevant current source and configuration; a matching commit
does not account for dirty files. Re-run only when changes, failures or unresolved concerns justify it.
