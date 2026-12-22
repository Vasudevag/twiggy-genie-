# Twiggy Genie submission guide

## Day 1 · Run the project and create the public repository

Unzip the project on your Mac and open Terminal in the `twiggy-genie` directory. Use Node.js 24, Git and GitHub CLI.

```bash
npm ci
npm test
npm start
```

Open [Genie](http://localhost:3000) and run the spicy vegetarian example. In another terminal tab, run the Inspector instructions in [README.md](README.md). Stop the local server with Ctrl+C when you finish.

The public GitHub repository must be new and created after the competition brief unlocks. From the extracted directory, authenticate to your GitHub account and publish it:

```bash
git init -b main
git add .
git commit -m "Build Twiggy Commerce and Genie"
gh auth login --hostname github.com --git-protocol https --web
gh repo create twiggy-genie --public --source=. --push
gh repo view --json url,visibility,createdAt
```

If you are publishing the existing workspace repository, skip `git init` and the initial commit when `git log -1` already shows the project commit. Check that GitHub reports `PUBLIC`. Keep `.env` and database files out of the repository.

## Day 2 · Host the app

The included Dockerfile works on a Node container host. On Railway:

1. Create a project from the new GitHub repository and add the service. Railway can build the included Dockerfile from the project root.
2. Attach a persistent volume mounted at `/data` and run one replica. Set these service variables.

   | Variable | Value |
   | --- | --- |
   | `DB_PATH` | `/data/twiggy.sqlite` |
   | `RAILWAY_RUN_UID` | `0` for Railway’s root-owned volume |
   | `ENABLE_EVAL_TOKENS` | `true` |
   | `ENABLE_DEMO` | `true` |
   | `TRUST_PROXY_HOPS` | `1` for Railway’s reverse proxy |
   | `APP_ORIGIN` | The public HTTPS origin created in the next step |

3. In the service settings, generate a public domain and use `/api/health` for the health check. Set `APP_ORIGIN` to the exact public URL without a trailing slash. The service listens on `PORT` and defaults to 3000.
4. Add optional provider variables from `.env.example` if using an LLM. Keep provider credentials in the host’s variables and set a provider-side spend cap.
5. Verify the public health counts, sign up in the browser, and confirm a simulated order. Repeat the README’s Inspector steps with your public origin. Use the full public `/mcp` URL in the submission.
6. Run `npm run eval -- --base-url https://YOUR-DOMAIN --output EVAL_RESULTS.json` against the live service. Update the README table with the measured live results if you want to report them. Remote timing includes network transit and streamed rendering.

Confirm that your hosting plan supports a persistent volume and that deployment is active for the entire judging window. Railway references: [Express deployment](https://railway.com/guides/express), [persistent volumes](https://docs.railway.com/volumes).

## Day 3 · Rehearse and submit

- Save the public repository URL, public Genie URL and public MCP URL in the competition form. Share the test-token route and an example profile from the README. The evaluator can generate its own token.
- Open Genie in a fresh browser session. Show dietary and budget controls, a filtered cart, the tool trace, explicit checkout approval and live status.
- Use MCP Inspector to read a real menu and demonstrate the same checkout flow. Use a fresh evaluator token to demonstrate an allergen rejection.
- Show the high-total flow and explain why the two confirmations live in the commerce service.
- Discuss the corrected “Dosa Junction 7” parsing regression. Explain the five remaining dataset gaps and show the measured eval results.
- Keep your local run ready as a walkthrough fallback and verify the public links before the deadline.
