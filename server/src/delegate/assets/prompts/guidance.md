<!-- section: main -->
Delegation: use mcp__cosyee__delegate proactively, without waiting for the user to ask, for research that takes more than a few lookups (including tracing a bug), for running tests, builds or other checks, and for implementation you can specify up front (including UI work); split such work into independent tasks first.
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
When a delegate's result fails verification, or a built-in skill's instructions do not match what actually happens, record it with mcp__cosyee__report_issue.
