# Refund & Reverse Logistics AI Assistant Portal

A fully responsive, professional AI chatbot application for processing customer product returns, exchanges, replacements, and refund trackings. 

The application is architected with a secure Node.js proxy backend that communicates with the published AI Workflow Public Chat API using headers (`x-public-chat-key`), keeping secret keys protected from browser exposures, client storage, or code control leaks.

---

## 🏗️ Architecture Flow

```
User (Browser) 
  ⇆ React Chatbot Client (Vite, TypeScript, Tailwind CSS v4.0)
    ⇆ Node.js / Express Proxy (Middlewares: CORS, Rate Limiter)
      ⇆ Public Chat API (External Workflow Endpoint)
```

---

## 📂 Project Structure

```
├── package.json               # Root scripts to install and run both servers concurrently
├── .gitignore                 # Excludes environments, build dist folders, and node modules
├── backend/                   # Express backend proxy
│   ├── .env.example           # Example config template
│   ├── .env                   # Secret local config keys (API keys, URLs, Ports)
│   ├── tsconfig.json          # TypeScript backend compiler configurations
│   ├── package.json           # Backend dependency list (Express, Axios, CORS, RateLimiter)
│   └── src/
│       ├── index.ts           # Express server bootstrap (includes Global CORS and rate limiter)
│       ├── routes/
│       │   └── chatRoutes.ts  # POST /api/chat body validator
│       └── services/
│           └── aiChatService.ts # Inbound request runner, Axios client (timeout: 15s), and Offline Fallback Responder
└── frontend/                  # React chatbot frontend
    ├── package.json           # Client dependency configurations
    ├── vite.config.ts         # Vite bundler options with @tailwindcss/vite plugin
    └── src/
        ├── index.css          # Google Font Inter and Tailwind CSS imports
        ├── main.tsx           # React app mount bootstrap
        ├── App.tsx            # Main state manager (history, text buffers, loaders, retry and auto-scrollers)
        ├── services/
        │   └── api.ts         # Local backend fetch client
        └── components/
            ├── ChatHeader.tsx # Header with brand titles, pulsing statuses, and New Chat triggers
            ├── WelcomeScreen.tsx # Greeting card with 5 Suggested Prompt card triggers
            ├── ChatMessage.tsx # Messaging bubbles (User gradient, AI slate, custom Markdown rules, typing icons)
            └── ChatInput.tsx  # Message textarea supporting Enter, Shift+Enter, and character counters
```

---

## ⚡ Quick Start

Follow these steps to run the application locally:

### 1. Prerequisite Version Checks
Ensure you have Node.js and npm installed:
```bash
node -v # Recommended: v20+ (Tested: v22.13.1)
npm -v  # Recommended: v9+  (Tested: v10.9.2)
```

### 2. Configure Environment Variables
Copy the `.env.example` in `backend/` to a new `.env` file:
```bash
cp backend/.env.example backend/.env
```
Open `backend/.env` and update the variables with your published AI workflow endpoint credentials:
```env
PORT=5000
PUBLIC_CHAT_API_URL=https://api.yourdomain.com/v1/chat
PUBLIC_CHAT_API_KEY=your-x-public-chat-key-header
```
> **Note**: If you leave the variables as default placeholders, the backend will automatically run in **Mock Simulator Mode**. This allows you to interact with the chatbot immediately in the browser without having a live endpoint.

### 3. Install All Dependencies
From the root workspace folder, run:
```bash
npm run install:all
```
This script will sequentially run `npm install` in the root workspace, the `/backend` folder, and the `/frontend` folder.

### 4. Run Development Servers
Start both servers concurrently:
```bash
npm run dev
```
* **Express Proxy Backend**: Runs on [http://localhost:5000](http://localhost:5000)
* **Vite React Frontend**: Runs on [http://localhost:5173](http://localhost:5173)

Open [http://localhost:5173](http://localhost:5173) in your web browser to interact with the chatbot assistant.

### 5. Production Compilation Check
Compile and build both components for production release:
```bash
npm run build
```
The Express code is compiled into `backend/dist` and the static React bundle is compiled into `frontend/dist`.

---

## 🔒 Security Features Implemented

* **Secure Secrets Management**: The React frontend never stores or sends the `x-public-chat-key` value in requests or browser storage. All authentication is attached downstream in the Node.js service.
* **CORS Settings**: The Express server implements CORS restrictions, allowing traffic only from trusted development ports.
* **API Rate Limiter**: Implements `express-rate-limit` blocking request spams. It defaults to a maximum of 60 queries per 15 minutes per client IP.
* **Input Validation**: Messages are validated for non-empty text strings and capped at a maximum of 2,000 characters before sending downstream.
* **Error Resilience**: Includes connection failure interceptors and 15-second client timeouts. Downstream connection errors gracefully trigger warning bubbles in the UI with a **Retry** option.
