# Wordrush

Real-time word party game: everyone races to the same hidden word, 60 seconds a round. Players join with a 4-letter code or a link, with no sign-up.

## Run it locally

    npm install
    npm start        # http://localhost:3000
    npm test         # simulated multi-player game with short timers

## Put it online (Render, free)

1. Push these files to a public GitHub repository, all at the top level.
2. Open `https://render.com/deploy?repo=https://github.com/<you>/<repo>` and approve. `render.yaml` holds the settings.
3. Share the `https://....onrender.com` address.

## Good to know

- Games live in memory, so a server restart or redeploy ends games in progress. Run a single instance only.
- The server checks every guess. The answer is not sent to a player until they finish or the round ends.
- Scoring: 100 for solving, 50 per unused guess, up to 300 for time left. Unsolved: 10 per correct-spot letter in the best guess.
- Up to 12 players per party.

`words.json` was built from the an-array-of-english-words list, with answers picked by frequency (wordfreq). The font is Gabarito (SIL Open Font License).
