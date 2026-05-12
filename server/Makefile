.PHONY: build-ClaudeAgentFunction

# SAM invokes this target during `sam build` to assemble the Lambda package.
# ARTIFACTS_DIR is provided by SAM; we put exactly what Lambda needs into it.
#
# NOTE: SAM's CopySource step copies node_modules but doesn't preserve symlinks
# (Python's shutil.copytree default). That breaks .bin/tsc and other binaries.
# We force a clean install here to get working symlinks back.
build-ClaudeAgentFunction:
	rm -rf node_modules
	npm ci
	npm run build
	cp -R dist/. $(ARTIFACTS_DIR)/
	cp package.json package-lock.json $(ARTIFACTS_DIR)/
	cd $(ARTIFACTS_DIR) && npm ci --omit=dev --no-audit --no-fund
