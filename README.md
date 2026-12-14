# vajradb-web-ui

The browser UI built into [VajraDB](https://vajradb.github.io)'s server, a time-series historian for industrial data, free to run. Open the server's address (`http://127.0.0.1:8650/` by default) to browse and search the tags, see a tag's details and current value, draw its trend over a time range, list its recorded values and download them as CSV. The page is described in the [user guide](https://vajradb.github.io).

It runs on your own server, served by it; it isn't a hosted service. It is plain HTML, JavaScript and CSS, with no framework and no build step, and it reads everything through the server's documented HTTP API, the same requests any other client makes. Each server release includes the page as it is here.

Open source, under the [Apache License 2.0](LICENSE).
