# Convenience targets. Requires Python 3.10+, no pip dependencies.

PYTHON ?= python3
NODE ?= node --disable-warning=ExperimentalWarning
GATEWAY_URL ?= http://localhost:9000
SERVICE_URL ?= http://localhost:8080

.PHONY: help gateway example service test typecheck check chaos clean-db smoke baseline burst adversarial reset health

help:
	@echo "Targets:"
	@echo "  gateway        run the mock push gateway on :9000"
	@echo "  service        run the notification service on :8080 (Node 24+, TypeScript run directly, no npm install)"
	@echo "  test           run the service unit tests"
	@echo "  typecheck      type-check the service with tsc (installs dev dependencies)"
	@echo "  check          strict scorecard: gateway stats joined with the service DB (run after a scenario)"
	@echo "  chaos          load run with kill -9 + restart mid-run, then the strict check"
	@echo "  clean-db       delete the service's local database"
	@echo "  example        run the example stub service on :8080 (replace with yours)"
	@echo "  smoke          run the smoke scenario against \$$SERVICE_URL"
	@echo "  baseline       run the baseline scenario"
	@echo "  burst          run the burst scenario"
	@echo "  adversarial    run the adversarial scenario (restart gateway with high failure rates first)"
	@echo "  reset          clear the gateway's in-memory state"
	@echo "  health         check the gateway is up"
	@echo
	@echo "Override SERVICE_URL=... to point eval at your service."

gateway:
	$(PYTHON) mock_gateway/server.py

example:
	$(PYTHON) example_solution/service.py

service:
	$(NODE) service/src/main.ts

test:
	cd service && $(NODE) --test "test/*.test.ts"

typecheck:
	cd service && npm install --no-audit --no-fund && npx tsc -p .

check:
	$(NODE) service/tools/check.ts --gateway $(GATEWAY_URL)

chaos:
	$(NODE) service/tools/chaos.ts --gateway $(GATEWAY_URL)

clean-db:
	rm -rf service/data

smoke:
	$(PYTHON) eval/run.py smoke --target $(SERVICE_URL)

baseline:
	$(PYTHON) eval/run.py baseline --target $(SERVICE_URL)

burst:
	$(PYTHON) eval/run.py burst --target $(SERVICE_URL)

adversarial:
	@echo "Make sure the gateway is restarted with:"
	@echo "  FAIL_5XX_RATE=0.3 DROP_RATE=0.1 make gateway"
	$(PYTHON) eval/run.py adversarial --target $(SERVICE_URL)

reset:
	curl -s -X POST $(GATEWAY_URL)/_reset; echo

health:
	curl -s $(GATEWAY_URL)/_health; echo
