# JobSeeker

**English** | [Polski](README.pl.md)


AI-assisted job search tool that collects offers from multiple job boards, removes duplicates, scores them against your CV and tracks applications and follow-ups.

## Demo


https://github.com/user-attachments/assets/13a4c130-a8f0-4c64-a7d8-1eef18fae458


## Why I built it

Checking many job boards by hand takes time, and the same offer shows up in several places. I wanted one list, sorted by how well each offer matches my CV. I use JobSeeker in my own job search.

## Features

- Scans public job boards and imports job alerts from Gmail (read-only access)
- Removes duplicate offers across sources
- Scores each offer against your CV on a 1–100 scale; 70+ (configurable) is a strong match
- Location and contract filters
- Drafts application and follow-up messages
- Tracks application stages and reminds you about follow-ups
- Exports to CSV and JSON

## Location filters

The current rules reflect my own situation and are set in the code:

- remote: accepted
- hybrid: Warsaw only
- on-site: only in the home city detected from the CV

To use other rules, edit `isLocationDisallowedByWorkMode` in `server.ts` and the matching helper in `src/utils/formatters.ts`. Some feeds also query Białystok directly.

## Tech stack

React, TypeScript, Vite, Tailwind CSS, Express, Firebase (Authentication, Firestore), SQLite, OpenAI API or Gemini API.

## Getting started

Requirements: a recent Node.js version with built-in SQLite and TypeScript support (24 or newer recommended), a Firebase project and an OpenAI or Gemini API key.

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create your configuration files:
   ```bash
   cp .env.example .env
   ```
   ```bash
   cp firebase-applet-config.example.json firebase-applet-config.json
   ```
3. Put one API key in `.env` (OpenAI takes priority if both are set) and your Firebase web app settings in `firebase-applet-config.json`.
4. In Firebase, enable Google sign-in, create a Firestore database and deploy `firestore.rules`. For Gmail import, also enable the Gmail API in the same Google Cloud project.
5. Start the app and open http://localhost:3000:
   ```bash
   npm run dev
   ```

## Privacy and limitations

- This is a personal, local-use project. Most server endpoints have no authentication, so the server listens on `127.0.0.1` by default. Do not expose it to a network or the internet as it is.
- Your CV, job offers and the content of imported Gmail job alerts are sent to the AI provider you configure (Google Gemini or OpenAI). Your profile and application history are stored in your own Firebase project. Review the providers' data terms and leave out personal details you don't need.
- Job boards change their pages often, so some sources may stop working. Check each site's terms of use before collecting data from it.
- Match scores are AI estimates, not a hiring decision.
