# Wordrush

Real-time word party game: everyone races to the same hidden word, 60 seconds a round. Players join with a 4-letter code or a link, with no sign-up.

## Run it locally

    npm install
    npm start        # http://localhost:3000
    npm test         # simulated multi-player game with short timers

## Good to know

- Games live in memory, so a server restart or redeploy ends games in progress. Run a single instance only.
- The server checks every guess. The answer is not sent to a player until they finish or the round ends.
- Scoring: 100 for solving, 50 per unused guess, up to 300 for time left. Unsolved: 10 per correct-spot letter in the best guess.
- Up to 12 players per party.
