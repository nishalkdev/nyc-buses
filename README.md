# NYC Transit Live in 3D

- `public/index.html`: page, map, 3D vehicles and buses
- `public/trains.js`: subway trains, stations and line status
- `public/plan.js`: directions, arrival alerts, Home and Work, sharing
- `public/subway.json`: tracks, stations and timetable, made by `scripts/build_subway.py`
- `api/bus.js`: live buses from MTA Bus Time, keeps the key private
- `api/train.js`: live trains, delays and elevators (no key needed)

Set `MTA_KEY` in Vercel (Settings > Environment Variables, Production only). Without it, the buses are made up and the trains are still real.
Never put the key in this repo.

Not an official MTA site.
