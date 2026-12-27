<!--
SPDX-FileCopyrightText: Euro-Office contributors
SPDX-License-Identifier: AGPL-3.0-only
-->

# server

Node.js backend of DocumentServer: co-editing, opening and saving documents, conversions.

## Where things are

| Path                                  | What                                                   |
| ------------------------------------- | ------------------------------------------------------ |
| `DocService/sources/server.js`        | HTTP routes                                            |
| `DocService/sources/DocsCoServer.js`  | Co-editing over websockets, force save                 |
| `DocService/sources/canvasservice.js` | Open and save commands                                 |
| `DocService/sources/wopiClient.js`    | WOPI                                                   |
| `FileConverter/sources/converter.js`  | Takes conversion tasks from the queue and runs `x2t`   |
| `Common/`                             | Shared code and the default config in `Common/config/` |
| `AdminPanel/`, `Metrics/`             | Admin panel and statsd metrics                         |

## Build and run

In the [dev container](https://github.com/Euro-Office/DocumentServer/tree/main/develop), from `DocumentServer/develop`:

```sh
docker compose exec -T eo make server/docservice   # also server/converter, server/adminp, server/metrics
```

Logs are in `/var/log/euro-office/documentserver/{docservice,converter}/{out,err}.log`.

## Test

```sh
npm ci
for d in Common DocService FileConverter; do npm --prefix $d ci; done

npm run "unit tests"
npm run code:check          # eslint and prettier, also runs in CI

# one test file
cd DocService && ../node_modules/.bin/jest --inject-globals=false --config=../tests/jest.config.js utils.tests
```

Database, storage, RabbitMQ and Redis tests need running services, see `.github/workflows/` and [tests/redis](tests/redis/README.md).

## Debug

The installed services are packed binaries. To use a debugger, run DocService from source in the container (`docker compose exec eo bash`):

```sh
make server/docservice        # needed once, installs the dependencies
supervisorctl stop docservice
cd /var/www/euro-office/documentserver/server/DocService
runuser -u ds -- env HOME=/home/ds NODE_ENV=production-linux \
  NODE_CONFIG_DIR=/etc/euro-office/documentserver APPLICATION_NAME=euro-office \
  LD_LIBRARY_PATH=/var/www/euro-office/documentserver/server/FileConverter/bin \
  node --inspect=0.0.0.0:9229 /develop/server/DocService/sources/server.js
```

- Publish the port to attach from the host: add `"127.0.0.1:9229:9229"` to the `eo` ports in `docker-compose.yml`. Never expose it to a network, it allows running any code
- To go back to the installed service, stop yours with Ctrl+C, then run `supervisorctl start docservice`
- To keep the files of failed conversions, set `FileConverter.converter.errorfiles` to a folder name

## Known traps

- Editors only open if the server has the same version. Outside release builds it comes from `PRODUCT_VERSION`, which the dev container sets
- `make sdkjs` restarts the installed docservice. Stop it again if you run DocService from source
- There can be several DocService processes, so shared state belongs in Redis or the database, not in memory

## Contributing

- Follow the [contribution guidelines](https://github.com/Euro-Office/.github/blob/main/CONTRIBUTING.md) and the [AI Contribution Policy](https://github.com/Euro-Office/.github/blob/main/AI_POLICY.md)
- Changed upstream files keep their header and get our notice after it. New files get only the two SPDX lines
