pipeline {
    agent any


    triggers {
        // Ask GitHub for new commits every minute.
        // With a webhook (ngrok), replace this line with: githubPush()
        pollSCM('* * * * *')
    }

    options {
        disableConcurrentBuilds()
        timestamps()
        timeout(time: 30, unit: 'MINUTES')
    }

    environment {
        // ID of the Docker Hub "Username with password" credential in Jenkins.
        DOCKERHUB = credentials('dockerhub-creds')
        RABBIT = "rabbitmq-ci-${BUILD_NUMBER}"
        // Who gets the result of every build (comma separated)
        NOTIFY_EMAILS = 'revanth2005puppala@gmail.com, monureddig@gmail.com, jitinvenkatasaik2006@gmail.com'
    }

    stages {
        stage('Checkout') {
            steps {
                checkout scm
            }
        }

        stage('Install') {
            steps {
                sh 'npm ci'
            }
        }

        stage('Typecheck') {
            steps {
                sh 'npm run typecheck'
            }
        }

        stage('Test') {
            steps {
                // A throwaway broker on a random local port, so the live RabbitMQ tests run too.
                sh '''
                    docker run -d --name "$RABBIT" -p 127.0.0.1::5672 rabbitmq:3.13
                    # Wait by reading the log: running rabbitmq tools inside the container
                    # while it is still starting can crash the broker.
                    for i in $(seq 1 45); do
                        docker logs "$RABBIT" 2>&1 | grep -q "Server startup complete" && break
                        sleep 2
                    done
                    PORT=$(docker port "$RABBIT" 5672/tcp | cut -d: -f2)
                    RABBITMQ_URL="amqp://localhost:$PORT" npm test
                '''
            }
            post {
                always {
                    sh 'docker rm -f "$RABBIT" || true'
                }
            }
        }

        stage('Security audit') {
            steps {
                // Reports problems without failing the build.
                catchError(buildResult: 'SUCCESS', stageResult: 'UNSTABLE') {
                    sh 'npm audit --audit-level=high'
                }
            }
        }

        stage('Build images') {
            steps {
                sh '''
                    for svc in coordinator storage-node request-service matching-service auth-service; do
                        docker build -t "$DOCKERHUB_USR/emergency-$svc:$BUILD_NUMBER" \
                                     -t "$DOCKERHUB_USR/emergency-$svc:latest" \
                                     -f "services/$svc/Dockerfile" .
                    done
                    docker build -t "$DOCKERHUB_USR/emergency-web:$BUILD_NUMBER" \
                                 -t "$DOCKERHUB_USR/emergency-web:latest" web
                '''
            }
        }

        stage('Image scan (Trivy)') {
            // The gate: every image is scanned for known vulnerabilities, and the build stops here
            // (nothing is pushed or deployed) when one rated HIGH or CRITICAL has a fix available.
            // Unfixed ones are ignored, because nobody can act on them. A report and an SBOM (the
            // list of everything inside each image) are kept with the build.
            steps {
                sh '''
                    mkdir -p trivy-reports
                    chmod 777 trivy-reports
                    docker volume create trivy-cache >/dev/null
                    scan() { docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v trivy-cache:/root/.cache/ \
                                 -v "$PWD/trivy-reports:/out" aquasec/trivy:0.58.1 "$@"; }
                    status=0
                    for name in coordinator storage-node request-service matching-service auth-service web; do
                        image="$DOCKERHUB_USR/emergency-$name:$BUILD_NUMBER"
                        scan image --quiet --format cyclonedx --output "/out/$name-sbom.json" "$image"
                        scan image --quiet --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 \
                             --format table --output "/out/$name-vulnerabilities.txt" "$image" || status=1
                        cat "trivy-reports/$name-vulnerabilities.txt"
                    done
                    exit $status
                '''
            }
            post {
                always {
                    archiveArtifacts artifacts: 'trivy-reports/*', allowEmptyArchive: true
                }
            }
        }

        stage('Push images') {
            steps {
                sh '''
                    echo "$DOCKERHUB_PSW" | docker login -u "$DOCKERHUB_USR" --password-stdin
                    for name in coordinator storage-node request-service matching-service auth-service web; do
                        docker push "$DOCKERHUB_USR/emergency-$name:$BUILD_NUMBER"
                        docker push "$DOCKERHUB_USR/emergency-$name:latest"
                    done
                '''
            }
            post {
                always {
                    sh 'docker logout || true'
                }
            }
        }

        stage('Deploy to Kubernetes') {
            steps {
                // Ansible deploys the images pushed above to minikube. The passwords
                // come from the encrypted ansible/group_vars/all/vault.yml; its key is
                // the Jenkins "Secret file" credential 'ansible-vault-pass'.
                withCredentials([file(credentialsId: 'ansible-vault-pass', variable: 'VAULT_PASS_FILE')]) {
                    sh '''
                        ansible-playbook ansible/deploy.yml \
                            -e dockerhub_user="$DOCKERHUB_USR" -e image_tag="$BUILD_NUMBER" \
                            --vault-password-file "$VAULT_PASS_FILE"
                    '''
                }
            }
        }
    }

    post {
        success {
            echo "Build ${BUILD_NUMBER} passed."
        }
        failure {
            echo "Build ${BUILD_NUMBER} failed. Check the stage that is marked red."
        }
        always {
            // Needs the Email Extension plugin with an SMTP server set up in Jenkins.
            // The recipients are NOTIFY_EMAILS in the environment block above.
            emailext(
                to: env.NOTIFY_EMAILS,
                subject: "${env.JOB_NAME} #${env.BUILD_NUMBER}: ${currentBuild.currentResult}",
                body: """Result: ${currentBuild.currentResult}
Job: ${env.JOB_NAME}
Build: #${env.BUILD_NUMBER}
Duration: ${currentBuild.durationString.replace(' and counting', '')}
Details: ${env.BUILD_URL}
""",
                attachLog: currentBuild.currentResult != 'SUCCESS'
            )
        }
    }
}
