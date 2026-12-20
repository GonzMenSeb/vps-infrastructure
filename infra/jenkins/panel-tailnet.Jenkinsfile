pipeline {
    agent any

    // Concurrency, build retention and the EDIT parameter are job properties set by Job DSL in
    // casc.yml.j2. Declaring any of them here would make Declarative rewrite them.
    options {
        timeout(time: 30, unit: 'MINUTES')
    }

    stages {
        stage('Edit and push') {
            steps {
                sshagent(credentials: ['github-write-ssh-key']) {
                    sh '''
                        set +x
                        set -eu
                        umask 077
                        scratch=$(mktemp -d "${TMPDIR:-/tmp}/panel-tailnet.XXXXXX")
                        trap 'exit 143' TERM INT HUP
                        trap 'rm -rf "$scratch" "$WORKSPACE/repo"' EXIT
                        rm -rf "$WORKSPACE/repo" "$WORKSPACE/result.txt"
                        git clone --quiet --branch main --single-branch "$PANEL_TAILNET_REPO" "$WORKSPACE/repo"
                        cp "$WORKSPACE/repo/infra/jenkins/panel-tailnet.sh" "$WORKSPACE/repo/infra/jenkins/panel_tailnet_edit.py" "$scratch/"
                        WORK_DIR="$WORKSPACE/repo" \
                            OUTPUT_FILE="$WORKSPACE/result.txt" \
                            bash "$scratch/panel-tailnet.sh"
                    '''
                }
                script {
                    currentBuild.description = readFile('result.txt').trim()
                }
            }
        }
    }

    post {
        always {
            sh 'rm -rf "$WORKSPACE/repo" "$WORKSPACE/result.txt" "${TMPDIR:-/tmp}"/panel-tailnet.* || true'
        }
    }
}
