package researchbot

import (
	"strings"

	"cbctv2/server/internal/ai"
)

func strProp(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}

func intProp(desc string) map[string]any {
	return map[string]any{"type": "integer", "description": desc}
}

func boolProp(desc string) map[string]any {
	return map[string]any{"type": "boolean", "description": desc}
}

func strArrayProp(desc string) map[string]any {
	return map[string]any{
		"type":        "array",
		"description": desc,
		"items":       map[string]any{"type": "string"},
	}
}

func objSchema(props map[string]any, required ...string) map[string]any {
	if props == nil {
		props = map[string]any{}
	}
	schema := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

// ResearchBotToolSpecs builds the native function-calling ToolSpec list scoped to the
// Bot's role and current group contract.
func ResearchBotToolSpecs(bot Bot, room *Group) []ai.ToolSpec {
	inResearch := room != nil && room.IsResearchGroup()
	role := canonicalResearchRole(bot)
	hasRepo := room != nil && strings.TrimSpace(room.RepoPath) != ""

	specs := []ai.ToolSpec{
		{
			Name:        "list_bots",
			Description: "List all Bots, their roles, models, presence statuses, runtime states, and Groups.",
			Parameters:  objSchema(nil),
		},
		{
			Name:        "list_bot_models",
			Description: "List all configured model providers, saved models, and local agent CLIs.",
			Parameters:  objSchema(nil),
		},
		{
			Name:        "update_bot",
			Description: "Update a Bot's name, role, appearance, instructions, modelRef, effort, presenceStatus, permissionPreset, workDir, or extraDirs.",
			Parameters: objSchema(map[string]any{
				"bot":              strProp("Bot name or id (empty for self)"),
				"name":             strProp("New Bot display name"),
				"role":             strProp("Role label"),
				"color":            strProp("Color: orange|cyan|blue|green|violet|magenta|red|yellow"),
				"shape":            strProp("Shape: kitty|bear|octopus|spark|sprout|bloom|bunny|puppy|star|moon|cloud|whale"),
				"instructions":     strProp("System instructions"),
				"modelRef":         strProp("Model reference (<providerId>/<modelId>)"),
				"effort":           strProp("Reasoning effort: low|medium|high"),
				"presenceStatus":   strProp("Presence status: online|focus|dnd"),
				"permissionPreset": strProp("Permission preset: ask|auto|full"),
				"workDir":          strProp("Primary workspace directory"),
				"extraDirs":        strArrayProp("Additional readable directories"),
			}),
		},
		{
			Name:        "update_group",
			Description: "Update a group's name, notice, mode, members, or admin.",
			Parameters: objSchema(map[string]any{
				"group":  strProp("Group id or name"),
				"name":   strProp("New group name"),
				"notice": strProp("Group notice"),
				"mode":   strProp("admin|everyone"),
				"add":    strArrayProp("Bot ids or names to add"),
				"remove": strArrayProp("Bot ids or names to remove"),
				"admin":  strProp("Admin bot id or name"),
			}),
		},
		{
			Name:        "note_bot",
			Description: "Leave a one-way FYI private note in another Bot's inbox without waking it.",
			Parameters: objSchema(map[string]any{
				"to":      strProp("Target Bot name or id"),
				"message": strProp("Note content"),
			}, "to", "message"),
		},
		{
			Name:        "post_to_group",
			Description: "Post a message into a group chat.",
			Parameters: objSchema(map[string]any{
				"group":   strProp("Group id or name"),
				"message": strProp("Message text"),
				"intent":  strProp("request|notice"),
			}, "message"),
		},
		{
			Name:        "group_todo",
			Description: "Manage group todo items (add, toggle, remove, list).",
			Parameters: objSchema(map[string]any{
				"action": strProp("add|toggle|remove|list"),
				"text":   strProp("Todo text (for add)"),
				"id":     strProp("Todo id (for toggle/remove)"),
			}, "action"),
		},
		{
			Name:        "group_task",
			Description: "Manage structured group tasks (open, update, complete, cancel, show).",
			Parameters: objSchema(map[string]any{
				"action":   strProp("open|update|complete|cancel|show"),
				"goal":     strProp("Task goal"),
				"id":       strProp("Task id"),
				"status":   strProp("active|review|blocked"),
				"progress": strProp("Progress note"),
				"result":   strProp("Completion result"),
			}, "action"),
		},
		{
			Name:        "group_goal",
			Description: "Manage the group's active goal (draft, start, advance, pause, resume, complete, cancel).",
			Parameters: objSchema(map[string]any{
				"action":     strProp("draft|start|advance|pause|resume|complete|cancel"),
				"title":      strProp("Goal title"),
				"objective":  strProp("Goal objective"),
				"acceptance": strProp("Acceptance criteria"),
				"summary":    strProp("Completion/advance summary"),
			}, "action"),
		},
		{
			Name:        "memory_save",
			Description: "Save a durable memory note for bot, group, or team scope.",
			Parameters: objSchema(map[string]any{
				"scope":   strProp("bot|group|team"),
				"content": strProp("Memory content"),
				"kind":    strProp("note|fact|preference"),
			}, "content"),
		},
		{
			Name:        "memory_delete",
			Description: "Delete an existing memory item by id.",
			Parameters: objSchema(map[string]any{
				"id": strProp("Memory id"),
			}, "id"),
		},
		{
			Name:        "read_own_chat",
			Description: "Read messages from this Bot's 1v1 chat history.",
			Parameters: objSchema(map[string]any{
				"query": strProp("Optional search query"),
				"limit": intProp("Max messages to return"),
			}),
		},
		{
			Name:        "read_group_chat",
			Description: "Read recent messages from a group chat.",
			Parameters: objSchema(map[string]any{
				"group": strProp("Group id or name"),
				"limit": intProp("Max messages to return"),
			}),
		},
		{
			Name:        "ask_user",
			Description: "Present structured choice options to the user and pause the turn until answered.",
			Parameters: objSchema(map[string]any{
				"title": strProp("Card title"),
				"prompt": strProp("Prompt question"),
				"options": map[string]any{
					"type": "array",
					"items": objSchema(map[string]any{
						"id":          strProp("Option id"),
						"label":       strProp("Short button label"),
						"description": strProp("Optional explanation"),
					}, "id", "label"),
				},
				"allowCustom": boolProp("Allow custom free-text response"),
			}, "prompt"),
		},
		{
			Name:        "show_view",
			Description: "Render a structured DeepView widget (metrics, table, bar, line, donut, or steps) in chat.",
			Parameters: objSchema(map[string]any{
				"title":    strProp("Widget title"),
				"viewType": strProp("metrics|table|bar|line|donut|steps"),
				"metrics": map[string]any{
					"type":  "array",
					"items": map[string]any{"type": "object"},
				},
				"columns": strArrayProp("Table columns"),
				"rows": map[string]any{
					"type":  "array",
					"items": strArrayProp("Row cells"),
				},
				"points": map[string]any{
					"type":  "array",
					"items": map[string]any{"type": "object"},
				},
				"steps": map[string]any{
					"type":  "array",
					"items": map[string]any{"type": "object"},
				},
			}, "viewType"),
		},
		{
			Name:        "request_secret",
			Description: "Prompt the user to securely submit an API key, token, or secret.",
			Parameters: objSchema(map[string]any{
				"name":     strProp("Secret environment variable name, e.g. OPENAI_API_KEY"),
				"title":    strProp("Prompt title"),
				"delivery": strProp("env|file"),
			}, "name"),
		},
		{
			Name:        "schedule_create",
			Description: "Create a recurring scheduled prompt for this Bot or group.",
			Parameters: objSchema(map[string]any{
				"title":       strProp("Schedule title"),
				"prompt":      strProp("Prompt to run on schedule"),
				"intervalSec": intProp("Interval in seconds"),
			}, "title", "prompt"),
		},
		{
			Name:        "list_files",
			Description: "List files inside the active workspace.",
			Parameters: objSchema(map[string]any{
				"path": strProp("Relative directory path (default '.')"),
			}),
		},
		{
			Name:        "read_file",
			Description: "Read a file inside the active workspace.",
			Parameters: objSchema(map[string]any{
				"path":      strProp("Relative or allowed workspace file path"),
				"startLine": intProp("1-based start line"),
				"endLine":   intProp("1-based end line"),
			}, "path"),
		},
		{
			Name:        "search_code",
			Description: "Search text inside files in the active workspace.",
			Parameters: objSchema(map[string]any{
				"query": strProp("Search query string"),
				"path":  strProp("Relative directory or file path"),
			}, "query"),
		},
		{
			Name:        "readx_search_papers",
			Description: "Search papers in the user's ReadX literature library.",
			Parameters: objSchema(map[string]any{
				"query": strProp("Search keywords"),
				"limit": intProp("Max papers to return"),
			}, "query"),
		},
		{
			Name:        "readx_read_paper",
			Description: "Read pages or search excerpts from a paper in the ReadX library.",
			Parameters: objSchema(map[string]any{
				"key":   strProp("ReadX document key"),
				"page":  intProp("1-based page number"),
				"query": strProp("Optional focus query"),
			}, "key"),
		},
		{
			Name:        "read_skill",
			Description: "Load full SKILL.md instructions or a reference file from an assigned research skill.",
			Parameters: objSchema(map[string]any{
				"skill": strProp("Skill name or id"),
				"file":  strProp("Optional relative path e.g. references/..."),
			}, "skill"),
		},
	}

	// Only Chief / Main Bot or non-research bots can delegate_work (prevents Critic/Architect from spawning back-channel Scout loops).
	if !inResearch || role == "chief" || role == "" || bot.IsMain {
		specs = append(specs, ai.ToolSpec{
			Name:        "delegate_work",
			Description: "Delegate a tracked work task (#W...) to an in-group Bot.",
			Parameters: objSchema(map[string]any{
				"to":         strProp("Target in-group Bot name or id"),
				"goal":       strProp("Clear actionable goal and deliverable"),
				"deliver_to": strProp("caller|user (optional, defaults to caller)"),
			}, "to", "goal"),
		})
	}

	// In Research Groups, only Scout and Chief may invoke external network literature/web searches;
	// Architect, Critic, Writer, and Engineer work directly from local survey/ notes so plan building never stalls on endless paper fetching.
	if !inResearch || role == "scout" || role == "chief" || role == "" {
		specs = append(specs,
			ai.ToolSpec{
				Name:        "academic_search",
				Description: "Search academic literature across the internet (arXiv, OpenAlex, Crossref) returning real titles, authors, years, venues, DOIs, arXiv IDs, citations, and abstracts.",
				Parameters: objSchema(map[string]any{
					"query":    strProp("Academic search query (English keywords recommended for best coverage)"),
					"source":   strProp("all|arxiv|openalex|crossref (default all)"),
					"limit":    intProp("Max results to return (default 8, max 20)"),
					"yearFrom": intProp("Optional earliest publication year filter, e.g. 2022"),
				}, "query"),
			},
			ai.ToolSpec{
				Name:        "web_search",
				Description: "Search the open web and GitHub repositories for open-source baselines, benchmarks, project pages, and technical articles.",
				Parameters: objSchema(map[string]any{
					"query": strProp("Web search query"),
					"limit": intProp("Max results to return (default 8, max 15)"),
				}, "query"),
			},
			ai.ToolSpec{
				Name:        "web_fetch",
				Description: "Fetch and read the text content of a public http/https web page (e.g. arXiv abstract, GitHub README, benchmark page).",
				Parameters: objSchema(map[string]any{
					"url":      strProp("Public http/https URL"),
					"maxChars": intProp("Max characters to return (default 12000)"),
				}, "url"),
			},
		)
	}

	if bot.IsMain {
		specs = append(specs,
			ai.ToolSpec{
				Name:        "create_bot",
				Description: "Create a new specialist Bot on the team.",
				Parameters: objSchema(map[string]any{
					"name":         strProp("Short Bot name"),
					"role":         strProp("Role label"),
					"shape":        strProp("kitty|bear|octopus|spark|sprout|bloom|bunny|puppy|star|moon|cloud|whale"),
					"color":        strProp("orange|cyan|blue|green|violet|magenta|red|yellow"),
					"instructions": strProp("Bot instructions"),
					"modelRef":     strProp("Optional model reference"),
					"workDir":      strProp("Optional workspace directory"),
					"groupId":      strProp("Optional group id"),
				}, "name", "role", "instructions"),
			},
			ai.ToolSpec{
				Name:        "create_group",
				Description: "Create a new multi-Bot collaboration group.",
				Parameters: objSchema(map[string]any{
					"name":    strProp("Group name"),
					"members": strArrayProp("Member Bot names or ids"),
					"admin":   strProp("Admin Bot name or id"),
					"mode":    strProp("admin|everyone"),
					"notice":  strProp("Group notice"),
					"workDir": strProp("Workspace directory"),
				}, "name", "members"),
			},
			ai.ToolSpec{
				Name:        "delete_group",
				Description: "Delete an existing group by id or name.",
				Parameters: objSchema(map[string]any{
					"group": strProp("Group id or name"),
				}, "group"),
			},
		)
	}

	canWriteFiles := !inResearch || role == "" || role == "scout" || role == "architect" || role == "writer" || role == "engineer"
	if canWriteFiles {
		specs = append(specs,
			ai.ToolSpec{
				Name:        "write_file",
				Description: "Write or overwrite a file in your permitted workspace directory.",
				Parameters: objSchema(map[string]any{
					"path":    strProp("File path"),
					"content": strProp("Full file contents"),
				}, "path", "content"),
			},
			ai.ToolSpec{
				Name:        "patch_file",
				Description: "Replace an exact target snippet inside an existing file.",
				Parameters: objSchema(map[string]any{
					"path":        strProp("File path"),
					"target":      strProp("Exact existing text"),
					"replacement": strProp("Replacement text"),
				}, "path", "target", "replacement"),
			},
			ai.ToolSpec{
				Name:        "mkdir",
				Description: "Create a directory in your permitted workspace area.",
				Parameters: objSchema(map[string]any{
					"path": strProp("Directory path"),
				}, "path"),
			},
			ai.ToolSpec{
				Name:        "rename_file",
				Description: "Rename or move a file inside your permitted workspace area.",
				Parameters: objSchema(map[string]any{
					"from": strProp("Source path"),
					"to":   strProp("Destination path"),
				}, "from", "to"),
			},
			ai.ToolSpec{
				Name:        "delete_file",
				Description: "Delete a file inside your permitted workspace area.",
				Parameters: objSchema(map[string]any{
					"path": strProp("File path"),
				}, "path"),
			},
		)
	}

	if !inResearch || ((role == "engineer" || role == "runner") && hasRepo) {
		specs = append(specs, ai.ToolSpec{
			Name:        "run_command",
			Description: "Run a shell command in the workspace.",
			Parameters: objSchema(map[string]any{
				"command": strProp("Command line string"),
			}, "command"),
		})
	}

	if !inResearch || role == "engineer" || role == "chief" || bot.IsMain {
		specs = append(specs, ai.ToolSpec{
			Name:        "update_experiment_plan",
			Description: "Create or update the live step-by-step Experiment Plan checklist (rendered inline in chat with live spinner/pending/completed indicators). Call once before coding with Step 1 in_progress and remaining steps pending, then call again after each step completes to mark it completed and advance the next step to in_progress.",
			Parameters: objSchema(map[string]any{
				"title":      strProp("Optional plan title, e.g. PhysAgent-SSD 实验执行计划"),
				"sourcePath": strProp("Optional source specification path, defaults to plan/experiment_plan.md"),
				"steps": map[string]any{
					"type":        "array",
					"description": "Ordered list of 3-8 concrete implementation & verification steps",
					"items": objSchema(map[string]any{
						"id":     strProp("Stable step id, e.g. step-1"),
						"title":  strProp("Concise actionable step label shown in the checklist"),
						"status": strProp("pending|in_progress|completed|error"),
						"detail": strProp("Optional brief note or error reason"),
					}, "title", "status"),
				},
			}, "steps"),
		})
	}

	if inResearch {
		if role == "engineer" && hasRepo {
			specs = append(specs, ai.ToolSpec{
				Name:        "create_worktree",
				Description: "Create an isolated git worktree branch for an experiment (Frozen Zone protected).",
				Parameters: objSchema(map[string]any{
					"branch": strProp("Branch name, e.g. exp-ablation-1"),
				}, "branch"),
			})
		}
		if hasRepo && (role == "critic" || role == "chief" || role == "engineer" || role == "architect" || bot.IsMain) {
			specs = append(specs, ai.ToolSpec{
				Name:        "read_branch_diff",
				Description: "Inspect git diff of an experiment worktree branch.",
				Parameters: objSchema(map[string]any{
					"branch": strProp("Branch name"),
					"file":   strProp("Optional file path filter"),
				}),
			})
		}
		if role == "critic" {
			specs = append(specs, ai.ToolSpec{
				Name:        "veto_branch",
				Description: "Veto an experiment branch in the immutable ledger with a specific reason.",
				Parameters: objSchema(map[string]any{
					"branch": strProp("Branch name"),
					"reason": strProp("Detailed veto reason"),
				}, "branch", "reason"),
			})
		}
		if role == "chief" || bot.IsMain {
			specs = append(specs,
				ai.ToolSpec{
					Name:        "configure_research_pipeline",
					Description: "Configure or update research pipeline fields for this group (including goalStage, probeCmd, and selectedIdeaId).",
					Parameters: objSchema(map[string]any{
						"topicTitle":     strProp("Research topic title"),
						"repoPath":       strProp("Local git repo path"),
						"trainCmd":       strProp("Training command"),
						"evalCmd":        strProp("Evaluation command"),
						"probeCmd":       strProp("Fast minimal falsifiable probe command (5%-10% compute)"),
						"goalStage":      strProp("ideation|survey_and_plan|experiment_only|manuscript_draft"),
						"selectedIdeaId": strProp("Selected candidate idea id"),
						"autoPilot":      strProp("full_auto|milestone_gate"),
						"frozenPaths":    strArrayProp("Read-only evaluation paths"),
					}),
				},
				ai.ToolSpec{
					Name:        "advance_pipeline_stage",
					Description: "Advance the research pipeline to the next stage.",
					Parameters: objSchema(map[string]any{
						"stage":   strProp("topic_scoping|literature_survey|hypothesis_ideation|experiment_plan|experiment_exec|result_synthesis|manuscript_draft|completed"),
						"summary": strProp("Stage transition summary"),
					}),
				},
			)
		} else if role == "architect" {
			specs = append(specs, ai.ToolSpec{
				Name:        "configure_research_pipeline",
				Description: "Register the fast minimal falsifiable probe command (probeCmd, 5%-10% compute) designed in plan/experiment_plan.md so Runner executes the probe before full training.",
				Parameters: objSchema(map[string]any{
					"probeCmd": strProp("Fast minimal falsifiable probe command (5%-10% compute)"),
				}, "probeCmd"),
			})
		}
		if role == "architect" || role == "scout" || role == "critic" || role == "chief" || bot.IsMain {
			specs = append(specs, ai.ToolSpec{
				Name:        "propose_innovation_ideas",
				Description: "Register or update structured candidate innovation ideas (orthogonal mechanisms, novelty collision check results, Critic 4D scores/verdicts) and optionally emit the interactive IdeaPitchCard.",
				Parameters: objSchema(map[string]any{
					"emitCard": boolProp("Set true (Chief) to attach the interactive IdeaPitchCard widget in chat"),
					"candidates": map[string]any{
						"type": "array",
						"items": objSchema(map[string]any{
							"id":                 strProp("Candidate id, e.g. idea-1"),
							"title":              strProp("Short crisp idea title"),
							"axis":               strProp("representation|optimization|inference"),
							"targetFailure":      strProp("Concrete failure mode or tension in current SOTA"),
							"brokenAssumption":   strProp("Implicit assumption broken by this idea"),
							"coreMechanism":      strProp("One-sentence sharp core mechanism (no A+B Franken-model)"),
							"computeFootprint":   strProp("Estimated VRAM/runtime and code footprint"),
							"minimalProbe":       strProp("Fast 5%-10% falsifiable probe experiment"),
							"collisionQueries":   strArrayProp("3 English queries for novelty collision check"),
							"noveltyStatus":      strProp("green|yellow|red|unchecked"),
							"closestCompetitors": strArrayProp("Top 1-2 closest prior papers/repos"),
							"noveltySummary":     strProp("Plain novelty collision conclusion & differentiation"),
							"criticScore":        map[string]any{"type": "number", "description": "Overall reviewer score 1-10"},
							"criticVerdict":      strProp("primary|fallback|rejected"),
							"criticComment":      strProp("Sharp reviewer comment in plain language"),
							"rejectionRisk":      strProp("Biggest top-venue rejection risk"),
							"supportingCiteKeys": strArrayProp("Verified citation keys backing this idea"),
						}, "id"),
					},
				}, "candidates"),
			})
		}
		if role == "chief" || role == "architect" || role == "scout" || bot.IsMain {
			specs = append(specs, ai.ToolSpec{
				Name:        "save_to_idea_canvas",
				Description: "Save a high-potential innovation idea (by ideaId or explicit fields) with verified citations into ReadX's ResearchIdeas canvas.",
				Parameters: objSchema(map[string]any{
					"ideaId":      strProp("Candidate id from propose_innovation_ideas (recommended)"),
					"question":    strProp("Optional manual research question / title"),
					"observation": strProp("Optional observation / SOTA failure gap"),
					"hypothesis":  strProp("Optional core hypothesis"),
					"method":      strProp("Optional core mechanism"),
					"experiment":  strProp("Optional probe & ablation design"),
					"status":      strProp("Idea|Planned|Running|Rejected|Adopted"),
				}),
			})
		}
		if role == "scout" || role == "chief" || bot.IsMain {
			specs = append(specs, ai.ToolSpec{
				Name:        "register_verified_citation",
				Description: "Register a verified bibliographic reference into the group's whitelist.",
				Parameters: objSchema(map[string]any{
					"citeKey": strProp("BibTeX citation key"),
					"title":   strProp("Paper title"),
					"authors": strProp("Authors"),
					"year":    intProp("Publication year"),
					"venue":   strProp("Venue / journal / conference"),
					"doi":     strProp("DOI"),
					"arxivId": strProp("arXiv ID"),
					"docKey":  strProp("ReadX document key"),
					"bibtex":  strProp("Raw BibTeX entry"),
				}, "citeKey", "title"),
			})
		}
		if role == "writer" || role == "critic" || role == "chief" || bot.IsMain {
			specs = append(specs, ai.ToolSpec{
				Name:        "verify_manuscript_grounding",
				Description: "Run citation whitelist & experiment metric ledger grounding verification on the manuscript draft.",
				Parameters:  objSchema(nil),
			})
		}
	}

	return specs
}
