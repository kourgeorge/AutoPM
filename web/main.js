'use strict';
// Boot: connect to the engine and keep the page fresh. Loaded last.
// Plain script loaded with <script defer> in web/index.html; shares top-level names with the other web/*.js files.
// A web process may be opened before its engine. Retry read-only initialization,
// including command discovery and strategy loading; never replay a user submission.
async function connectDashboard() {
  try { await start(); if ($('notice').textContent.startsWith('Waiting for engine:')) notice(''); }
  catch (error) {
    started = false;
    stream?.close();
    setLive(false);
    notice('Waiting for engine: ' + error.message);
    setTimeout(connectDashboard, 3000);
  }
}
void connectDashboard();
// Backstop for anything the stream misses, such as an action expiring with no new activity.
setInterval(()=>{if(started)refresh().catch(e=>notice('Could not refresh account: '+e.message));},10000);
// Countdowns on the agent pills move every second without asking the server.
setInterval(()=>{renderThinking();renderAgentFloor();},1000);
