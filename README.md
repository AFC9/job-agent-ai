# Volatile — Local AI Job Discovery & Resume Tailor Agent

A 100% locally run AI career agent (**Volatile**) that crawls live private job boards and Government job notifications across all fields, filters out incompatible country/location and off-field listings, strictly enforces years of experience and qualifications, ranks openings as **Great Fit**, **Okay Fit**, or **Bad Fit** with direct application links, tailors ATS-optimized anti-slop resumes, and generates ATS-parseable PDFs backed by PostgreSQL (with embedded SQLite fallback) and Gmail/Mobile OTP authentication.

## Project Structure
- `backend/` — Node.js HTTP API server (`server.js`), CLI (`cli.js`), config (`config.js`), PostgreSQL/SQLite migrations (`db/`), Gmail/Mobile OTP auth (`auth/`), core matching/crawling/tailoring/PDF engines (`core/`), and LLM client (`llm/`).
- `frontend/` — Static web UI (`index.html`, `styles.css`, `app.js`, and `assets/`).
- `data/` & `output/` — Local database/profile, discovered jobs, application history, and generated PDFs.

## Setup & How to Run Locally

### 1. Run Database Migrations & Start the Web Dashboard
```zsh
npm run migrate
npm run ui
```
Then open `http://127.0.0.1:3456` in your browser.

### 2. Sign In, Store Resume & Save Preferences
- Sign in via **Gmail (OAuth or Email OTP)** or **Mobile Number + SMS OTP** to persist your profile across sessions.
- Upload your `.pdf`, `.docx`, `.txt`, or `.md` resume once—it stays stored in the database (update anytime with **Update Stored Resume**).
- Add all your custom job preferences (location, remote/hybrid, salary/CTC, excluded terms) in Step **2** and click **Save Preferences**.

### 3. Crawl Private Jobs & Government Notifications
- Click **Crawl Jobs & Govt Notifications** to search live private job boards and Government notifications filtered to your country, field, experience years, and studies.
- Use **Open Application Link** to apply directly on the official portal, or **Tailor Resume** to generate a tailored anti-slop PDF.

### CLI Usage
```zsh
npm run migrate
npm start -- import-resume /path/to/your-resume.pdf
npm start -- discover --type all --skills "React,Node.js" --qual "B.Tech Electronics" --exp 1 --location "India"
npm start -- tailor --jd-url "https://company.com/careers/role" --apply-url "https://boards.greenhouse.io/company/jobs/123"
npm start -- status
```
