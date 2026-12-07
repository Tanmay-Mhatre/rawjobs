# Product Marketing Context

**Document version:** v2
**Last updated:** 2026-12-07

Shared context for the marketing skills (copywriting, copy-editing, product-marketing and others).
Every fact here comes from the repo: `README.md`, `apps/site/src/index.html`, `PRIVACY.md` and
`design/README.md`. When those files change, update this one. They win if the two disagree.

## Product Overview
**One-liner:** Jobs, straight from the source.
**What it does:** RawJobs reads companies' own careers pages, ranks every job by how well it fits you,
and sends you straight to the company's site to apply. It runs on your own Windows, Mac or Linux
computer, with a dashboard only that computer can reach.
**Product category:** Job search app / job radar (how people search: "job search app", "careers page
job search", "job alerts").
**Product type:** Free, open-source desktop app (local server + web dashboard + `rawjobs` CLI).
**Business model:** Free, MIT licensed, no paid tier, no account. Source:
https://github.com/Tanmay-Mhatre/rawjobs. Site: https://www.rawjobs.workers.dev

## Target Audience
**Who:** Job seekers in any field and any country, or remote. Setup offers 33 job families, from
healthcare, education and logistics to engineering, sales and finance.
**Primary use case:** Find new roles on company careers pages early, without checking each page by hand.
**Jobs to be done:**
- Watch the companies I care about and tell me when a job that fits me appears.
- Show me which jobs fit me best, and why, so I spend my applications well.
- Keep track of where I applied and what to do next.
**Use cases:**
- Daily or scheduled scans ("Schedule a scan for 08:00 and read new matches with your coffee.")
- Telegram alerts for new matches, plus an optional daily summary
- Pipeline: Saved, Applied, Interviewing, Offer, Closed, with next steps
- Finding a LinkedIn connection at the company ("Talk to someone who works here")
**Works best when:** companies post jobs on an online hiring system (Greenhouse, Lever, Ashby,
Workday and others). Roles filled only through agencies or on paper won't be in it.

## Personas
B2C, single user: the job seeker decides, installs and uses it. No buying committee.

## Problems & Pain Points
**Core problem:** Applications sent through job sites often go nowhere, and checking dozens of careers
pages by hand doesn't happen.
**Why alternatives fall short:**
- Big job sites show reposted or copied jobs, ranked their own way, and keep your search on their servers.
- Applying through a job site or agency can leave your resume with the middleman instead of the
  company's hiring system.
- Good roles often appear on careers pages before LinkedIn, or never reach it.
**What it costs them:** Wasted applications, missed early openings, hours of manual checking.
**Emotional tension:** "Sent 50 applications and heard back from 2?" (site hook; rhetorical, not a statistic).

## Competitive Landscape
**Direct:** HiringCafe (web): reads companies' careers pages too, but your search lives on its servers.
career-ops (open source, AI CLI): checks postings, but needs an AI command-line tool and you run each scan.
**Secondary:** LinkedIn and Indeed (jobs posted there or copied from elsewhere, ranked their own way);
Jobright and Simplify (AI matching, autofill, paid tiers, your data on their servers).
**Indirect:** Checking careers pages by hand, or recruiters and agencies.
The homepage compare table ("How it's different") names LinkedIn, HiringCafe, Jobright, Simplify and
career-ops, including where they win (no install, phone apps). It says it was checked on each
product's own site in November 2026; re-check before reusing any of its claims. The footer says RawJobs
is not affiliated with any job site named. Don't name new competitors in public copy without the owner's OK.

## Differentiation
**Key differentiators:**
- Jobs come straight from each company's own careers page, and you apply there.
- A score from 0 to 100 built from rules you can read and change (title, place, keywords, industry
  points). "A score you can argue with." No AI in scoring.
- Runs on your computer. Your resume, settings and results stay there. No account, no usage data sent.
- Free and open source, with no paid tier.
**Why customers choose it:** Earlier and more direct jobs, a ranking they can check, and privacy.

## Objections
| Objection | Response |
|-----------|----------|
| I have to install something | Said openly: "the one thing it asks of you: an install." One line, about a minute, no Node, git, account or admin rights. |
| Does it apply for me? | No. You read the job and apply yourself on the company's site. |
| Does it use AI? | No. Scores come from rules you can read and change. An optional add-on that prepares application answers with an AI model on your own computer is on the roadmap. |
| Does it work for my job and my country? | Most likely: 33 job families, any place or remote. Not for roles filled only through agencies or on paper. |
| Can I use it on my phone? | Not the app itself; alerts reach your phone through Telegram. |

**Anti-persona:** Someone who wants jobs applied for them automatically, wants a phone-only app, or looks
for roles that are never posted online.

## Switching Dynamics
**Push:** Few replies from job-site applications; reposted and stale listings; opaque rankings.
**Pull:** Jobs straight from the source, early; a readable score; privacy; free.
**Habit:** Scrolling LinkedIn or Indeed every day; saved searches already set up there.
**Anxiety:** Installing an app from the internet; whether their field or country is covered.

## Customer Language
**How they describe the problem:** [NEED: verbatim lines from users: GitHub Discussions, issues, messages]
**How they describe us:** [NEED: verbatim user quotes]
**Words to use:** source, live, raw, direct, first; careers page; apply on the company's site; score;
rules you can read.
**Words to avoid:** AI-powered, smart, seamless, revolutionize, dream job, hot new opportunity,
enterprise-grade, personalized feed.
**Glossary:**
| Term | Meaning |
|------|---------|
| Radar | Jobs ranked by best match, with starred companies and quick filters |
| Pipeline | Tracker: Saved, Applied, Interviewing, Offer, Closed |
| Companies | The companies you watch: starter packs, suggestions, add by link |
| Directory | The shared, weekly-rebuilt list of companies and their careers pages |
| Scan | A check of your companies' careers pages for new jobs |

## Brand Voice
Plain, specific, a little dry. Show the number, skip the hype. Write to "you"; the interface never says "we".

| Attribute | Means | Doesn't mean | Example line |
|-----------|-------|--------------|--------------|
| Plain | Short everyday words, one idea per sentence | Dumbed down | "Checking 50 careers pages by hand doesn't happen. This does it for you." |
| Specific | Show the number and the reason | Stats for show | "74: title 30, place 20, keywords 14, industry 10" |
| Honest | Say the limits and the cost | Apologetic | "An honest look, including the one thing it asks of you: an install." |
| A little dry | Calm, understated wit | Jokes, hype, exclamation marks | "Where you applied may be why." |

**Rules:** Sentence case everywhere. No emoji. No em dashes; use a period or a colon. Buttons start with a
verb and say what happens ("Scan now", "Apply at Stripe"); never "OK", "Submit" or "Click here". Every
number explains itself.
**Tone by context:**
- Errors: say what happened and what to try ("This board returned no jobs. Check the link or try the company's main careers page.").
- Empty states: plain, with the next step ("No jobs matched this scan. Adding Dubai would show 23 more.").
- Launches and what's new: `New:` / `Improved:` / `Fixed:` lines, plain facts.
**Terms we own:** source, live, raw, direct, first. Tagline: "Jobs, straight from the source." Subline: "See it before LinkedIn does."
**Never use:** hype words above, because they promise what a rule-based tool can't check.

## Proof Points
**Metrics:** Counts (companies, live jobs, hiring systems, boards) change every week. Never write a
fixed number: the site fills them in at build time (`__COMPANIES__`, `__COMPANIES_ROUND__`,
`__FEED_JOBS__` and others; see `apps/site/README.md`). Stable facts you may state: 0 to 100 score,
33 job families, about a minute to install, about 3 minutes to set up, directory rebuilt weekly.
GitHub stars are shown only once there are at least 50.
**Customers:** None to name. Individual users, no logos.
**Testimonials:** [NEED: real user quotes, with permission]
**Value themes:**
| Theme | Proof |
|-------|-------|
| Straight from the source | Links go to the company's own careers page (site, README) |
| A score you can argue with | Score breakdown shown on every job; rules editable in Settings |
| Private | `PRIVACY.md`: data stays on your computer, no telemetry, no account |
| Free | MIT license, no paid tier |

## Goals
**Business goal:** More people using RawJobs (installs and GitHub stars).
**Conversion action:** Install (the one-line command on the site), then run the first scan.
**Current metrics:** [NEED: install and active-user numbers, if tracked]

## Learnings
*Decisions and tested lessons. Newest first. Keep it to about 20 active entries.*
| Date | Learning | Evidence | Applies to | Status |
|------|----------|----------|------------|--------|
| 2026-10-14 | Never use fixed counts in copy; use the live directory numbers | Owner decision (counts go stale weekly) | All copy | active |

## Changelog
*Newest first. One line per revision: what changed and why.*
- v2 (2026-12-07): Competitive Landscape now matches the homepage compare table (five named tools, not two).
- v1 (2026-12-07): Initial context, drafted from README, site, PRIVACY.md and design/README.md.
