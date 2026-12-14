# vajradb-web-ui

![The web page showing tag plant/area1/boiler1/TI-101 chosen in the tag tree: its description, current value in degC with Good quality, settings and labels, and a six-hour trend with a step change and a red band where the readings were Bad](images/web-trend.png)

The browser UI built into [VajraDB](https://vajradb.github.io)'s server, a time-series historian for industrial data, free to run. Open the server's address (`http://127.0.0.1:8650/` by default) to browse and search the tags, see a tag's details and current value, draw its trend over a time range, list its recorded values and download them as CSV. The page is described in the [user guide](https://vajradb.github.io).

It runs on your own server, served by it; it isn't a hosted service. It is plain HTML, JavaScript and CSS, with no framework and no build step, and it reads everything through the server's documented HTTP API, the same requests any other client makes. Each server release includes the page as it is here.

Search the tags by name, description, unit or labels:

![The tag search with "pressure" typed: three pressure tags listed by their full names, the first chosen and its trend shown](images/web-search.png)

List a tag's recorded values, with their quality, below its trend:

![The recorded values of a tag over nine minutes, below its trend: each row's local time, its time in milliseconds, its value and its quality, one Bad row in red with no value, drawn as a red band on the trend](images/web-recorded.png)

Open source, under the [Apache License 2.0](LICENSE).
