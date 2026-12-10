# Open Dental API facts

What we saw when we used Open Dental's public test database, plus what its docs say. Each fact carries a date. "Observed"
means we saw it ourselves on the test database on 2026-12-10. "Documented" means an Open Dental page says it, linked
beside the fact. Anything we have not checked is marked unverified.

The test database is shared and its rows can change at any time. The published test key is on
[API Setup](https://www.opendental.com/site/apisetup.html).

Our reader is in `src/schedule/opendental/`. It only reads. `npm run od:record` saves our own rows as fixtures.

## Observed on the test database, 2026-12-10

- **Writes work with the test key.** POST to `/patients` and `/appointments` each returned 201. We only wrote rows whose Note starts with `overhear-demo:`. (Observed 2026-12-10.)
- **Times carry an offset when asked.** `DateTimeFormatString=yyyy-MM-dd HH:mm:ss zzz` returns times such as `2026-12-19 11:20:00 -08:00`. Without it, times have no offset. The offset was -08:00 on the test database. Where that offset comes from is unverified: the office server or Open Dental's cloud. The docs pages we read do not describe this parameter. (Observed 2026-12-10.)
- **PUT moves a time.** `PUT /appointments/{AptNum}` with a new `AptDateTime` changed the start from 10:20 to 11:20. (Observed 2026-12-10.)
- **PUT .../Break sets the status to Broken.** `PUT /appointments/{AptNum}/Break` left `AptStatus` as `"Broken"`. The [Appointments page](https://www.opendental.com/site/apiappointments.html) documents the call and says only a Scheduled appointment can be broken. (Observed 2026-12-10.)
- **History records every change.** `GET /histappointments?AptNum=85` returned one `Created` row, then one `Changed` row per edit. Each row has `HistApptAction`, `HistDateTStamp` and `ApptSource` (`EConnector` for our calls). Our move and our break gave two `Changed` rows. The [HistAppointments page](https://www.opendental.com/site/apihistappointments.html) lists the actions Created, Changed, Missed, Cancelled and Deleted, and does not define `HistDateTStamp` or `ApptSource`. (Observed 2026-12-10.)
- **DELETE on appointments is not a valid method.** The [Appointments page](https://www.opendental.com/site/apiappointments.html) documents no DELETE for them, and we did not find one that works. So a `Deleted` history row can only come from staff in the desktop app. We have not seen one. (Observed 2026-12-10.)
- **Absent has one signal.** `GET /appointments/{AptNum}` for a number that does not exist returned 404 with the JSON string body `"Appointment not found."`. (Observed 2026-12-10.)
- **A 400 can mean two things.** Our own bad request gives a 400 with a message naming the problem, such as `"dateStart format must be yyyy-MM-dd."`. Open Dental's docs say a request can fail when the office server is off, but the pages we read give no status or body for it. The real office-off body is unverified, so the reader treats a 400 as could-not-read and never as absent. (Observed 2026-12-10. [API Setup](https://www.opendental.com/site/apisetup.html) says requests are routed to the office.)
- **No 429 in 8 back-to-back GETs.** On the developer test key, 8 GETs in a row all succeeded. (Observed 2026-12-10.) The documented throttle for the Read All permission is 1 request per 5 seconds. See [API Permissions](https://www.opendental.com/site/apipermissions.html). Our client waits 5 seconds between requests to stay inside it.

## Not documented or not tested

- **The page size of `GET /appointments` is not documented.** The [Appointments page](https://www.opendental.com/site/apiappointments.html) shows `Offset` only in examples. We saw pages of up to 100 rows, so the reader treats 100 as a ceiling and stops at an empty page, never at a short one. (Checked 2026-12-10.)
- **API Events (webhooks) were not tested on the test database.** The [API Events page](https://www.opendental.com/site/apievents.html) describes Database Events (polled, batched, retried for up to three days) and UI Events. We have not subscribed to either. (Untested as of 2026-12-10.)
- **The offset's source** and **the office-off 400 body** are described above. Both are unverified.
- **A 500 from Open Dental** has never been seen. `synthetic-500.json` in the fixtures is made up, in the shape of the error bodies we did see (a JSON string).
