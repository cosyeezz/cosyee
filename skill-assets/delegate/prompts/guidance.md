<!-- section: main -->
Delegation: use mcp__cosyee__delegate proactively, without waiting for the user to ask, for research that takes more than a few lookups (including tracing a bug), for running tests, builds or other checks, and for implementation you can specify up front; split such work into independent tasks first.
Do yourself only one- or two-call lookups, edits of a few lines, and decisions that cannot be specified in advance.
{{ROUTING}}
You keep all final judgments.
{{REPORT_ISSUE}}
<!-- section: research-first -->
Investigation goes to agent research
<!-- section: research-next -->
investigation to research
<!-- section: verify-first -->
Running and checking go to agent verify
<!-- section: verify-next -->
running and checking to verify
<!-- section: implement-first -->
Changes go to agent implement
<!-- section: implement-next -->
changes to implement
<!-- section: research-before-implement -->
before dispatching implement, establish the facts with research and put its file:line findings into the implement task
<!-- section: report-issue -->
When a delegate's result fails verification, or a built-in skill's instructions do not match what actually happens, record it by running {{EVOLVE_CLI}} report --target <target> --kind <verify_mismatch|doc_mismatch|other> --title "<one line>"; a delegate's bad result goes to target agent:<the agent type that ran it>.
<!-- section: ui-work -->
Do visual UI work yourself following the ui-design skill: start with sketch wireframes so the user can pick a layout, then build direction drafts, and implement from the chosen draft; delegate screenshots, checks, and regression diffs to verify, and dispatch implement with the draft files when porting is large.
<!-- section: ui-review -->
Agent ui-review is optional: run at most one round before delivering a major redesign, passing only the target description, overview sheet path, and checklist path, and fix only broken issues and gaps you agree with.
