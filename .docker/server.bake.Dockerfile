# ==============================================================================
# MODULE DOCKERFILE
# This file is not meant to be built standalone. It is consumed by the 
# docker-bake.hcl files in the parent monorepos.
# ==============================================================================

#### BASE ####
FROM ubuntu:24.04 AS web-base
    # apt doesn't retry a 404 or a size mismatch, which a mirror server that
    # lags behind the index gives for a while: try again on a fresh index
    RUN for attempt in 1 2 3 4 5; do \
            apt-get update && \
            apt-get install -y ca-certificates curl gnupg wget zip brotli bzip2 && \
            curl -fsSL https://deb.nodesource.com/setup_26.x | bash - && \
            apt-get install -y nodejs && \
            npm install -g @yao-pkg/pkg@6.24.0 grunt-cli && \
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
    ARG TARGETARCH
    ARG PRODUCT_NAME

    ARG BRANDING_DIR

    ENV PRODUCT_VERSION=${PRODUCT_VERSION}

    COPY server/Common/package.json server/Common/npm-shrinkwrap.json /server/Common/
    RUN --mount=type=cache,target=/root/.npm cd /server/Common && npm ci

    COPY server/DocService/package.json server/DocService/npm-shrinkwrap.json /server/DocService/
    # sharp's install script downloads libvips by itself, without the retries
    # npm has for the registry
    RUN --mount=type=cache,target=/root/.npm cd /server/DocService && \
        for attempt in 1 2 3; do \
            npm ci && break; \
            [ "$attempt" -lt 3 ] || exit 1; \
            sleep 30; \
        done

    COPY server/FileConverter/package.json server/FileConverter/npm-shrinkwrap.json /server/FileConverter/
    RUN --mount=type=cache,target=/root/.npm cd /server/FileConverter && npm ci

    COPY server/Metrics/package.json server/Metrics/npm-shrinkwrap.json /server/Metrics/
    RUN --mount=type=cache,target=/root/.npm cd /server/Metrics && npm ci

    COPY server/AdminPanel/server/package*.json /server/AdminPanel/server/
    RUN --mount=type=cache,target=/root/.npm cd /server/AdminPanel/server && npm ci

    COPY server/AdminPanel/client/package*.json /server/AdminPanel/client/
    RUN --mount=type=cache,target=/root/.npm cd /server/AdminPanel/client && npm ci

    COPY server/ /server

    ### Branding
    COPY --from=brand-icons /[s]erver /server/

    ENV BUILD_ROOT=${BUILD_ROOT}

    # Fail before pkg silently drops a module whose pkg.scripts entry matches no file.
    RUN cd /server && npm run check:pkg-scripts

    RUN TARGETARCH_PKG=$(echo "$TARGETARCH" | sed 's/amd64/x64/') && \
        cd /server/Common && \
        sed "s|\(const buildVersion = \).*|\1'${PRODUCT_VERSION}';|" -i sources/commondefines.js && \
        cd /server/DocService && \
        pkg . -t linux-"$TARGETARCH_PKG" --options max_old_space_size=4096 -o "${BUILD_ROOT}/docservice" && \
        cd /server/FileConverter && \
        pkg . -t linux-"$TARGETARCH_PKG" -o "${BUILD_ROOT}/fileconverter" && \
        cd /server/Metrics && \
        pkg . -t linux-"$TARGETARCH_PKG" -o "${BUILD_ROOT}/metrics" && \
        cd /server/AdminPanel/server && \
        pkg . -t linux-"$TARGETARCH_PKG" -o "${BUILD_ROOT}/adminpanel"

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