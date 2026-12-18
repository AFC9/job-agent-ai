# Volatile — Local AI Job Apply Agent

A 100% locally run AI career agent (**Volatile**) that crawls live private job boards and Government job notifications across all fields, scores openings against your uploaded resume or entered skills/qualifications, tailors ATS-optimized resumes without inventing fake experience, strips out "AI slop" phrasing via an automated critique loop, generates an ATS-parseable PDF, and opens a **new tab in your Chrome window** to scan for the Apply button and pre-fill applications for your final review.

## Project Structure
- `backend/` — Node.js HTTP API server (`server.js`), CLI (`cli.js`), config (`config.js`), core matching/crawling/tailoring/PDF engines (`core/`), LLM client (`llm/`), and Chrome Playwright automation (`browser/`).
- `frontend/` — Static web UI (`index.html`, `styles.css`, `app.js`, and `assets/`).
- `data/` & `output/` — Local profile, discovered jobs, application history, and generated PDFs.

## Setup & How to Run Locally

### 1. Start the Backend & Web Dashboard
```zsh
npm run ui
```
Then open `http://127.0.0.1:3456` in your browser.

### 2. Upload Your Generic Resume (First Step)
- In Section **1. Your Generic Resume**, upload your `.pdf`, `.docx`, `.txt`, or `.md` resume.
- Or from the CLI:
```zsh
npm start -- import-resume /path/to/your-resume.pdf
```
- You can click **View / Edit Parsed Profile** in the UI to inspect or edit [profile.json](file:///Users/ashishmane/.gemini/antigravity/scratch/job-apply-agent/data/profile.json).

### 3. Keep Your Google / LinkedIn Logins (New Tab in Same Chrome Window)
- Click **Launch Chrome (Keep Logins)** in the top-right of the Web UI (or run `npm run chrome`).
- Sign into Google / LinkedIn once in that Chrome window.
- Every time you click **Tailor & Auto-Apply in New Chrome Tab**, the agent attaches to that Chrome window over CDP (`http://127.0.0.1:9222`) and opens a **new tab**—so you stay logged in.

### 4. Tailor & Auto-Apply (Separate JD & Application Links)
- **Job Description (JD) Link**: Reads the JD. If **Application Form URL** is left blank, the agent opens the JD link in a new Chrome tab, scans for the **Apply** / **Apply Now** button, clicks it (handling new tabs or inline forms), and starts filling fields across the page and iframes.
- **Application Form URL (optional)**: Use this when the job posting and the application form are two different links.
- Configure your LLM in [.env](file:///Users/ashishmane/.gemini/antigravity/scratch/job-apply-agent/.env) (`ollama` for 100% local, `gemini`, or `openai`).

### CLI Usage
```zsh
npm start -- import-resume /path/to/your-resume.pdf
npm start -- discover --type all --skills "React,Node.js" --qual "B.Tech Electronics" --exp 2
npm run chrome
npm start -- tailor --jd-url "https://company.com/careers/role" --apply-url "https://boards.greenhouse.io/company/jobs/123"
npm start -- apply --jd-url "https://company.com/careers/role"
npm start -- status
```
