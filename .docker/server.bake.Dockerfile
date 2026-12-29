# ==============================================================================
# MODULE DOCKERFILE
# This file is not meant to be built standalone. It is consumed by the 
# docker-bake.hcl files in the parent monorepos.
# ==============================================================================

#### BASE ####
# The node binary built with here is also the one shipped to run the services.
FROM node:26.13.1-bookworm-slim AS node

FROM ubuntu:24.04 AS web-base
    COPY --from=node /usr/local/bin/node /usr/local/bin/
    COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
    COPY --from=node /usr/local/LICENSE /usr/local/share/node/LICENSE
    RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
        ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
    # apt doesn't retry a 404 or a size mismatch, which a mirror server that
    # lags behind the index gives for a while: try again on a fresh index
    RUN for attempt in 1 2 3 4 5; do \
            apt-get update && \
            apt-get install -y ca-certificates curl gnupg libatomic1 wget zip brotli bzip2 && \
            npm install -g grunt-cli && \
            break; \
            [ "$attempt" -lt 5 ] || exit 1; \
            sleep 60; \
        done && \
        rm -rf /var/lib/apt/lists/*

#### SERVER ####
FROM web-base AS server

    ARG PRODUCT_VERSION
    ARG COMPANY_NAME
    ARG BUILD_ROOT
    ARG PRODUCT_NAME

    ARG BRANDING_DIR

    ENV PRODUCT_VERSION=${PRODUCT_VERSION}

    COPY server/Common/package.json server/Common/package-lock.json /server/Common/
    RUN --mount=type=cache,target=/root/.npm cd /server/Common && npm ci --omit=dev

    COPY server/DocService/package.json server/DocService/package-lock.json /server/DocService/
    # sharp's install script downloads libvips by itself, without the retries
    # npm has for the registry
    RUN --mount=type=cache,target=/root/.npm cd /server/DocService && \
        for attempt in 1 2 3; do \
            npm ci --omit=dev && break; \
            [ "$attempt" -lt 3 ] || exit 1; \
            sleep 30; \
        done

    COPY server/FileConverter/package.json server/FileConverter/package-lock.json /server/FileConverter/
    RUN --mount=type=cache,target=/root/.npm cd /server/FileConverter && npm ci --omit=dev

    COPY server/Metrics/package.json server/Metrics/package-lock.json /server/Metrics/
    RUN --mount=type=cache,target=/root/.npm cd /server/Metrics && npm ci --omit=dev

    COPY server/AdminPanel/server/package*.json /server/AdminPanel/server/
    RUN --mount=type=cache,target=/root/.npm cd /server/AdminPanel/server && npm ci --omit=dev

    COPY server/AdminPanel/client/package*.json /server/AdminPanel/client/
    RUN --mount=type=cache,target=/root/.npm cd /server/AdminPanel/client && npm ci

    COPY server/ /server

    ### Branding
    COPY --from=brand-icons /[s]erver /server/

    ENV BUILD_ROOT=${BUILD_ROOT}

    RUN cd /server/Common && \
        sed "s|\(const buildVersion = \).*|\1'${PRODUCT_VERSION}';|" -i sources/commondefines.js && \
        /server/.docker/install-runtime.sh "${BUILD_ROOT}/server" && \
        mkdir -p "${BUILD_ROOT}/server/license" && \
        cp /usr/local/share/node/LICENSE "${BUILD_ROOT}/server/license/NodeJS.license"

    # Licence list and texts of the npm packages bundled above, from the installed packages
    RUN node /server/3d-party-lic-report/npm-licences.js "${BUILD_ROOT}/licenses" \
            /server/Common /server/DocService /server/FileConverter /server/Metrics \
            /server/AdminPanel/server /server/AdminPanel/client

    ENV APP_NAME=${COMPANY_NAME}

    # The editors' About text for the admin panel About page (AdminPanel/client/aboutHtml.js)
    COPY web-apps/build/about-html.mjs /web-apps/build/
    COPY web-apps/theme/euro-office/meta/about.json /web-apps/theme/euro-office/meta/
    # Changes on every commit, so declared after the cacheable steps
    ARG BUILD_COMMITS
    RUN cd /server/AdminPanel/client && \
        npm run build