# Career Radar

Career Radar is a job-discovery app. It collects recent openings from Jobicy and Remotive, and a Paperclip agent reviews those openings against a profile. The homepage shows the agent's shortlist and the rest of the matching feed.

Demo: [https://career-radar-production-5604772e.up.railway.app/](https://career-radar-production-5604772e.up.railway.app/)

Neither path applies to jobs or contacts employers.

## What it does

The homepage at [https://career-radar-production-5604772e.up.railway.app/](https://career-radar-production-5604772e.up.railway.app/) has two sections. **Shortlist** shows the roles Job Discovery saved, with the fit and the gap. **Feed** shows the other matching roles posted in the last 48 hours.

A role is kept when it is remote or in the United States, including Washington, DC, and the title matches one of these families. Internships, designer titles, and roles whose location is only outside the United States are left out. A listed salary under the preferred minimum stays on the page so you can still assess the role.

| Family | Titles it also matches |
| --- | --- |
| Software Engineer | Software developer, backend, frontend, and full-stack engineer |
| Product Engineer | Product engineer |
| Forward Deployed Engineer | Deployment strategist, field engineer, resident engineer, customer engineer, implementation engineer |
| Member of Technical Staff | Member of technical staff |
| Developer Advocate | Developer relations, technical evangelist, developer evangelist, technology evangelist, cloud advocate, platform evangelist, API evangelist, DevRel |
| Technical Sales Engineer | Technical sales engineer |

Each card shows the company, location, posting link, and salary when the board provides one. Feed cards also show the posted time. You can mark a role applied, delete it, and filter by role, the day it was added, and whether it is waiting or applied. A deleted role stays hidden if the board is refreshed.

Job Discovery reads the fictional profile, searches the same boards with the same keep rules, and saves recommendations. The homepage reads those saves. The company, agent, and task export are in [`paperclip/`](paperclip/).

## Architecture

```mermaid
flowchart LR
  You --> Homepage
  Homepage --> Jobicy["Jobicy public API"]
  Homepage --> JobsDB["data/jobs.sqlite"]
  Homepage --> RecsDB["data/recommendations.sqlite"]

  You --> Paperclip
  Paperclip --> JobDiscovery["Job Discovery agent"]
  JobDiscovery --> Cursor["Cursor agent"]
  Cursor --> MCP["Career Radar MCP server"]
  MCP --> Profile["profile.example.json"]
  MCP --> Boards["Jobicy and Remotive"]
  MCP --> RecsDB
```

The homepage stores the roles you review in `data/jobs.sqlite`. Job Discovery stores its recommendations in `data/recommendations.sqlite`. The homepage reads both, so the shortlist and the feed are one review screen.

Both boards are public APIs. Career Radar does not crawl LinkedIn or other job boards.

## MCP tools

The MCP server speaks over stdio. An agent calls these tools. The server reads the profile and board from files next to the project, so the process can start from another directory if the server path is absolute.

| Tool | What it returns |
| --- | --- |
| `get_candidate_profile` | Target roles, workplace and location preferences, optional minimum base pay, and evidence of past work |
| `search_jobs` | Recent roles from Jobicy and Remotive that match the watched titles and location. Optional title words must all appear in the title. `limit` caps the result |
| `save_job` | Saves one listing once. A second save of the same job key returns `already_saved` and keeps the first fit and gaps |

Listings are treated as untrusted text. A failed board request is an error, not an empty result.

## Paperclip agent

![Paperclip assigns a review to Job Discovery, which saves a shortlist for the homepage](paperclip/images/job-discovery-flow.png)

The exported company has one agent, **Job Discovery**. Its standing instructions are in [`paperclip/agents/job-discovery/AGENTS.md`](paperclip/agents/job-discovery/AGENTS.md):

- Use the profile and the listing. Do not invent qualifications.
- Separate required qualifications from preferences.
- Save only recommendations that can be defended.
- Report the shortlist on the assigned task.
- Do not apply or contact employers.

The sample task is [`paperclip/tasks/car-1/TASK.md`](paperclip/tasks/car-1/TASK.md): review recent openings from the multi-company boards and recommend up to three roles.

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

Git keeps the fictional profile and the Paperclip export. It does not keep:

- `data/jobs.sqlite` and `data/recommendations.sqlite`
- a real `profile.json`
- credentials, `.env` files, or machine-local config
- the live Paperclip instance under `~/.paperclip`

[`profile.example.json`](profile.example.json) is a fictional candidate. The minimum base pay in that file is 150000. When a yearly USD salary is listed, the homepage notes a range that starts below that minimum, or a salary that stays below it.

## Project layout

| Path | Role |
| --- | --- |
| `src/web.ts` | Homepage server |
| `src/discoverJobs.ts` | Jobicy and Remotive fetch and parse |
| `src/recommendations.ts` | Shortlist reader for the homepage |
| `src/jobDashboard.ts` | Homepage storage, filters, applied, and delete |
| `src/titleFamilies.ts` | Title matching |
| `src/server.ts` | MCP server |
| `src/getCandidateProfile.ts` | Profile reader |
| `src/searchJobs.ts` | Jobicy and Remotive search for the agent |
| `src/saveJob.ts` | Recommendation save |
| `paperclip/` | Exported company, agent, and task |
| `Career-Radar-PRD.md` | Original build notes for the profile, search, and save slice |

## Tests

```bash
pnpm test
```

The tests cover the profile reader, Jobicy and Remotive search, recommendation saves, title matching, the 48-hour window, role filters, delete, location matching, and salary formatting. They do not call the live boards.
