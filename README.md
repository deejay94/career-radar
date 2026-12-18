# Career Radar

Career Radar is a local job-discovery app. It collects recent openings, keeps a shortlist you can review, and gives a Paperclip agent a small set of tools for reading a profile, searching one employer board, and saving recommendations.

The homepage is for you. The Paperclip agent is for a reviewed search of one company's openings. Neither path applies to jobs or contacts employers.

## What it does

The homepage at [http://127.0.0.1:8787](http://127.0.0.1:8787) reads Jobicy's public remote-jobs API and adds roles posted in the last 48 hours.

A role is kept when the title or location says remote, Washington, DC, or the United States, and the title matches one of these families:

| Family | Titles it also matches |
| --- | --- |
| Software Engineer | Software developer, backend, frontend, and full-stack engineer |
| Product Engineer | Product engineer |
| Forward Deployed Engineer | Deployment strategist, field engineer, resident engineer, customer engineer, implementation engineer |
| Member of Technical Staff | Member of technical staff |
| Developer Advocate | Developer relations, technical evangelist, developer evangelist, technology evangelist, cloud advocate, platform evangelist, API evangelist, DevRel |
| Technical Sales Engineer | Technical sales engineer |

Each card shows the company, location, posting link, posted time, and salary when Jobicy provides one. You can mark a role applied, delete it, and filter by role, the day it was added, and whether it is waiting or applied. A deleted role stays hidden if the board is refreshed.

The Paperclip side is a separate review. The Job Discovery agent reads the fictional profile, searches the configured Ashby board, and saves recommendations with a fit and a gap. The completed company, agent, and task are in [`paperclip/`](paperclip/).

## Architecture

```mermaid
flowchart LR
  You --> Homepage
  Homepage --> Jobicy["Jobicy public API"]
  Homepage --> JobsDB["data/jobs.sqlite"]

  You --> Paperclip
  Paperclip --> JobDiscovery["Job Discovery agent"]
  JobDiscovery --> Cursor["Cursor agent"]
  Cursor --> MCP["Career Radar MCP server"]
  MCP --> Profile["profile.example.json"]
  MCP --> Ashby["Ashby job board API"]
  MCP --> RecsDB["data/recommendations.sqlite"]
```

The homepage and the agent do not share a database. The homepage stores the roles you review. The agent stores the recommendations it saves from the Ashby board.

Jobicy is a public API. Ashby is one employer's careers board, configured in [`board.example.json`](board.example.json). Career Radar does not crawl LinkedIn or other job boards.

## MCP tools

The MCP server speaks over stdio. An agent calls these tools. The server reads the profile and board from files next to the project, so the process can start from another directory if the server path is absolute.

| Tool | What it returns |
| --- | --- |
| `get_candidate_profile` | Target roles, workplace and location preferences, optional minimum base pay, and evidence of past work |
| `search_jobs` | Listed openings from the configured Ashby board. Optional title words must all appear in the title. `limit` caps the result |
| `save_job` | Saves one listing once. A second save of the same job key returns `already_saved` and keeps the first fit and gaps |

Listings are treated as untrusted text. A failed board request is an error, not an empty result.

## Paperclip agent

![Paperclip org chart with the Job Discovery agent](paperclip/images/org-chart.png)

The exported company has one agent, **Job Discovery**. Its standing instructions are in [`paperclip/agents/job-discovery/AGENTS.md`](paperclip/agents/job-discovery/AGENTS.md):

- Use the profile and the listing. Do not invent qualifications.
- Separate required qualifications from preferences.
- Save only recommendations that can be defended.
- Report the shortlist on the assigned task.
- Do not apply or contact employers.

The sample task is [`paperclip/tasks/car-1/TASK.md`](paperclip/tasks/car-1/TASK.md): review the configured employer's live openings and recommend up to three roles.

Paperclip assigns the task and launches the Cursor agent. That agent is the MCP client. Career Radar does the profile read, the board search, and the save. Paperclip records the task and the run.

## Run it

You need Node.js 22 or later and pnpm. The app uses Node's built-in SQLite module.

```bash
pnpm install
pnpm build
pnpm dashboard
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787). The server listens on localhost only. Set `PORT` to use another port.

Other commands:

| Command | Purpose |
| --- | --- |
| `pnpm test` | Build, then run the offline tests |
| `pnpm typecheck` | Typecheck without emitting files |
| `pnpm start` | Start the MCP server on stdio |

`pnpm start` waits for an MCP client. It is not a web page.

### Connect the MCP server

Register the built server with your MCP client. Use absolute paths. This example is the Cursor agent config at `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "career-radar": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/career-radar/dist/server.js"]
    }
  }
}
```

That file stays on your machine. It is not part of this repository.

### Import the Paperclip company

Paperclip requires Node.js 24.11 or later. From this repository, with a local Paperclip instance running:

```bash
npx paperclipai company import ./paperclip
```

The import recreates the company, the Job Discovery agent, and the sample task. It does not start the Career Radar app. Point the agent's MCP config at the built server before assigning a discovery task.

## Data that stays local

Git keeps the fictional profile, the example board, and the Paperclip export. It does not keep:

- `data/jobs.sqlite` and `data/recommendations.sqlite`
- a real `profile.json`
- credentials, `.env` files, or machine-local config
- the live Paperclip instance under `~/.paperclip`

[`profile.example.json`](profile.example.json) is a fictional candidate. The minimum base pay in that file is 150000. When a yearly USD salary is listed, the homepage notes a range that starts below that minimum, or a salary that stays below it.

## Project layout

| Path | Role |
| --- | --- |
| `src/web.ts` | Homepage server |
| `src/discoverJobs.ts` | Jobicy fetch and parse |
| `src/jobDashboard.ts` | Homepage storage, filters, applied, and delete |
| `src/titleFamilies.ts` | Title matching |
| `src/server.ts` | MCP server |
| `src/getCandidateProfile.ts` | Profile reader |
| `src/searchJobs.ts` | Ashby search |
| `src/saveJob.ts` | Recommendation save |
| `paperclip/` | Exported company, agent, and task |
| `Career-Radar-PRD.md` | Original build notes for the profile, search, and save slice |

## Tests

```bash
pnpm test
```

The tests cover the profile reader, Ashby search, recommendation saves, title matching, the 48-hour window, role filters, delete, location matching, and salary formatting. They do not call the live boards.
