---
status: accepted
---

# Workflows compose three step types

Named operations describe what a workflow does, not a new way to execute a step.

A workflow may contain only these atomic steps or another workflow:

- **Terminal** runs a shell command.
- **Human** asks the operator for a response.
- **Agent** gives instructions to a coding agent.

Every nested workflow follows the same rule. A workflow is a composition, not a
fourth atomic step type. Start and outcome connections define the graph and are
not steps. Saved workflows and presets have no exceptions.
