#!/usr/bin/env bash
# Starts minikube (if needed), builds images, applies manifests and waits until everything is ready.
set -euo pipefail
cd "$(dirname "$0")/.."

# Calico enforces the NetworkPolicies in k8s/80-network-policies.yaml (minikube's default does not).
minikube status >/dev/null 2>&1 || minikube start --cpus=4 --memory=6144 --cni=calico
if ! kubectl -n kube-system get pods 2>/dev/null | grep -q calico; then
  echo "WARNING: this minikube cluster has no Calico, so NetworkPolicies are NOT enforced."
  echo "         Recreate it with: minikube delete && ./scripts/deploy-k8s.sh"
fi
# The autoscalers (k8s/70-autoscaling.yaml) read CPU usage from metrics-server.
minikube addons enable metrics-server >/dev/null
./scripts/build-images.sh

kubectl apply -f k8s/00-namespace.yaml

# RabbitMQ credentials are generated here instead of living in git. An existing Secret is kept:
# RabbitMQ stores its user on its volume the first time it starts, so changing the password
# afterwards would lock the services out.
if ! kubectl -n emergency get secret rabbitmq-credentials >/dev/null 2>&1; then
  PASS="$(openssl rand -hex 16)"
  kubectl -n emergency create secret generic rabbitmq-credentials \
    --from-literal=RABBITMQ_DEFAULT_USER=emergency \
    --from-literal=RABBITMQ_DEFAULT_PASS="$PASS" \
    --from-literal=RABBITMQ_URL="amqp://emergency:$PASS@rabbitmq:5672"
  echo "created Secret rabbitmq-credentials with a random password"
fi

# The coordinator used to be a Deployment with Lease-based election; it is now a StatefulSet.
kubectl -n emergency delete deployment coordinator --ignore-not-found
kubectl -n emergency delete role,rolebinding coordinator-leader-election --ignore-not-found
kubectl -n emergency delete serviceaccount coordinator --ignore-not-found
kubectl -n emergency delete lease coordinator --ignore-not-found

# Auth secrets are generated here too and an existing Secret is kept: replacing the key pair would
# sign every user out, and the admin password is only used the first time the admin is created.
if ! kubectl -n emergency get secret auth-secrets >/dev/null 2>&1; then
  ENV_LINES="$(node scripts/gen-auth-secrets.mjs 2>/dev/null)"
  args=()
  while IFS= read -r line; do args+=("--from-literal=$line"); done <<< "$ENV_LINES"
  # Real email needs your Brevo account: BREVO_API_KEY=... BREVO_SENDER_EMAIL=... ./scripts/deploy-k8s.sh
  # Without them the codes are only printed in the auth service's log (development mode).
  if [ -n "${BREVO_API_KEY:-}" ] && [ -n "${BREVO_SENDER_EMAIL:-}" ]; then
    args+=("--from-literal=EMAIL_PROVIDER=brevo" "--from-literal=BREVO_API_KEY=$BREVO_API_KEY" "--from-literal=BREVO_SENDER_EMAIL=$BREVO_SENDER_EMAIL")
  else
    args+=("--from-literal=EMAIL_PROVIDER=console")
    echo "NOTE: no BREVO_API_KEY / BREVO_SENDER_EMAIL given, so sign-up codes are only printed in the auth service log."
  fi
  kubectl -n emergency create secret generic auth-secrets "${args[@]}"
  echo "created Secret auth-secrets (read the admin login with:"
  echo "  kubectl -n emergency get secret auth-secrets -o jsonpath='{.data.ADMIN_EMAIL}' | base64 -d; echo"
  echo "  kubectl -n emergency get secret auth-secrets -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d; echo )"
fi

# A Secret created before one-time codes existed lacks their key: add it without touching the rest.
if ! kubectl -n emergency get secret auth-secrets -o jsonpath='{.data.OTP_SECRET}' | grep -q .; then
  kubectl -n emergency patch secret auth-secrets --type merge -p \
    "{\"stringData\":{\"OTP_SECRET\":\"$(openssl rand -base64 48 | tr -d '\n=+/')\",\"EMAIL_PROVIDER\":\"console\"}}"
  echo "added OTP_SECRET to auth-secrets (EMAIL_PROVIDER=console until you set up Brevo)"
fi

kubectl apply -f k8s/
kubectl apply -k elk   # logging, in its own namespace
# Images use :latest with imagePullPolicy Never, so restart to pick up rebuilt images.
kubectl -n emergency rollout restart deployment auth-service request-service matching-service web
kubectl -n emergency rollout restart statefulset coordinator storage-s0 storage-s1 storage-s2

for d in auth-service request-service matching-service web; do
  kubectl -n emergency rollout status deployment/$d --timeout=180s
done
for s in rabbitmq storage-s0 storage-s1 storage-s2; do
  kubectl -n emergency rollout status statefulset/$s --timeout=180s
done

echo
kubectl -n emergency get pods -o wide
echo
echo "Open the UI:   minikube service web -n emergency"
echo "API URL:       minikube service request-service -n emergency --url"
echo "Kibana:        minikube service kibana -n logging   (takes a few minutes to start)"
